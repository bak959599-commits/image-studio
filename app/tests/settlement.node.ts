// 交付与收费必须一致：用本地模拟上游跑真实的 worker 流程，核对图片、文件、流水和成本。
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { appConfig } from "../lib/config";
import * as db from "../lib/db";
import { parseGatewayMetadata } from "../lib/gateway-metadata";
import * as catalog from "../lib/image-models";
import type { ImageModelInput } from "../lib/image-models";
import { resolveModelPreset } from "../lib/model-presets";
import { processQueuedTasks } from "../lib/queue";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const defaults = { ...appConfig };
const servers: Server[] = [];
let workspace = "";

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "image-studio-settlement-test-"));
  Object.assign(appConfig, defaults, {
    databasePath: path.join(workspace, "app.db"), imageStorageDir: path.join(workspace, "images"), imageApiBaseUrl: "", imageApiKey: "",
  });
});

afterEach(() => {
  db.closeDb();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  rmSync(workspace, { force: true, recursive: true });
});

interface Reply {
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
}

const images = (count = 1, headers = {}): Reply => ({ body: { data: Array.from({ length: count }, () => ({ b64_json: png })) }, headers });
const rejection: Reply = { status: 400, body: { error: { message: "content_policy_violation" } } };

async function startUpstream(reply: (count: number) => Reply) {
  const requests: Array<Record<string, unknown>> = [];
  const server = createServer(async (request, response) => {
    requests.push((await new Response(request as unknown as ReadableStream).json()) as Record<string, unknown>);
    const { body, headers, status = 200 } = reply(requests.length);
    response.writeHead(status, { "Content-Type": "application/json", ...headers });
    response.end(JSON.stringify(body));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests };
}

function useChannels(...urls: string[]): void {
  db.saveImageProviderChannels(
    urls.map((baseUrl, index) => ({ id: `c${index}`, name: `渠道${index}`, enabled: true, priority: index + 1, baseUrl, apiKey: "k" })),
  );
  db.setAppSetting("image_concurrency", "4");
}

const flexible = resolveModelPreset("gpt-image-2.5").capabilities;

function addModel(input: Partial<ImageModelInput> = {}) {
  return catalog.createImageModels([{
    apiModel: "gpt-image-2.5-flare", displayName: "G", vendor: "", description: "", enabled: true, isDefault: true, costPerImage: 0.04,
    capabilities: { ...flexible, maxN: 1 }, channels: [], ...input,
  }])[0];
}

function createUser(monthlyQuota: number, balance = 0) {
  const user = db.createUser({ email: "u@example.test", name: "u", passwordHash: "x", role: "member", groupId: null, monthlyQuota });
  if (balance > 0) {
    db.adjustUserBalance({ userId: user.id, amount: balance, note: "充值", actorId: "admin" });
  }
  return user;
}

function createTask(userId: string, modelId: string, input: Partial<db.CreateTaskInput> = {}) {
  return db.createGenerationTask({
    userId, modelId, mode: "text_to_image", prompt: "p", negativePrompt: null, size: "auto", quantity: 4, creditsPerImage: 100,
    templateId: null, sourceImageId: null, referenceStrength: 0.6, styleStrength: 0.7, ...input,
  });
}

/** 用户能看到的图片数、磁盘上的文件数、已用额度、余额 */
function outcome(userId: string) {
  const visible = db.listImages({ userId, isAdmin: false, mode: null, templateId: null, keyword: null, page: 1, pageSize: 60 }).length;
  const files = existsSync(appConfig.imageStorageDir)
    ? readdirSync(appConfig.imageStorageDir, { recursive: true, withFileTypes: true }).filter((entry) => entry.isFile()).length
    : 0;
  const { allowanceUsed, balance } = db.getUserFunds(userId);
  return { visible, files, allowanceUsed, balance };
}

const refunded = { visible: 0, files: 0, allowanceUsed: 0, balance: 50 };

for (const [name, stop] of [
  ["the user cancels", (taskId: string) => db.cancelGenerationTask(taskId)],
  ["the stuck-task sweeper fails the task", () => db.failStuckTasks(-60_000)],
] as const) {
  test(`no image survives a full refund when ${name} during saving`, async () => {
    useChannels((await startUpstream(() => images())).url);
    const user = createUser(380, 50);
    const task = createTask(user.id, addModel().id);
    let stopped = false;
    const watch = (): void => {
      const row = db.getGenerationTask(task.id);
      if (row?.progress_stage === "saving" && row.status === "processing") {
        stopped = true;
        stop(task.id);
      } else if (row?.status !== "succeeded") {
        setImmediate(watch);
      }
    };
    watch();
    await processQueuedTasks(1);
    assert.equal(stopped, true, "没有在保存阶段停止任务");
    assert.equal(db.getGenerationTask(task.id)?.status, "failed");
    assert.deepEqual(outcome(user.id), refunded);
  });
}

test("a storage error rolls back every image together with the charge", async () => {
  useChannels((await startUpstream(() => images())).url);
  const user = createUser(380, 50);
  const task = createTask(user.id, addModel().id);
  db.getDb().exec(`
    CREATE TRIGGER boom BEFORE INSERT ON generated_images WHEN (SELECT COUNT(*) FROM generated_images) >= 2
    BEGIN SELECT RAISE(ABORT, 'disk full'); END
  `);
  await processQueuedTasks(1);
  const row = db.getGenerationTask(task.id);
  assert.deepEqual([row?.status, row?.error_message, row?.credits_charged], ["failed", "disk full", 0]);
  assert.deepEqual(outcome(user.id), refunded);
});

test("partial success delivers what was produced and refunds the rest", async () => {
  const upstream = await startUpstream((count) => (count === 4 ? rejection : images(1, { "x-litellm-response-cost": "0.15" })));
  useChannels(upstream.url);
  const user = createUser(350, 80);
  const pricing = { currency: "USD", output_image_per_mtok: 30 };
  const model = addModel({ gateway: parseGatewayMetadata({ pricing }), gatewayChannelId: "c0" });
  const task = createTask(user.id, model.id, { creditsSurcharge: 6 });
  await processQueuedTasks(1);

  const row = db.getGenerationTask(task.id);
  assert.deepEqual([row?.status, row?.image_count, row?.credits_charged], ["succeeded", 3, 306]);
  assert.match(row?.error_message ?? "", /^只生成了 3 \/ 4 张，未生成的部分不收费。原因：渠道0：/);
  assert.deepEqual(outcome(user.id), { visible: 3, files: 3, allowanceUsed: 306, balance: 80 });
  const { month } = db.getAdminStats().finance;
  assert.deepEqual([month.credits, Number(month.upstreamCostUsd.toFixed(4)), month.measuredTasks], [306, 0.45, 1]);
});

test("images beyond the requested quantity are dropped and never charged", async () => {
  const upstream = await startUpstream(() => images(4));
  useChannels(upstream.url);
  const user = createUser(400, 5000);
  const task = createTask(user.id, addModel().id);
  await processQueuedTasks(1);
  const row = db.getGenerationTask(task.id);
  assert.deepEqual([upstream.requests.length, row?.image_count, row?.error_message], [4, 4, null]);
  assert.deepEqual(outcome(user.id), { visible: 4, files: 4, allowanceUsed: 400, balance: 5000 });
});

test("the worker sends the size and quality the task was priced with, or gives up and refunds", async () => {
  const upstream = await startUpstream(() => images());
  useChannels(upstream.url);
  const user = createUser(5000, 50);
  const model = addModel();
  const choose = (resolution: string, quality: string, requestedSize: string) =>
    createTask(user.id, model.id, { quantity: 1, size: "ecommerce_main_1_1", resolution, quality, requestedSize });
  const capabilities = (patch: object) => catalog.updateImageModel(model.id, { capabilities: { ...flexible, maxN: 1, ...patch } });

  const removedTier = choose("4K", "high", "2880x2880");
  const removedQuality = choose("1K", "max", "1024x1024");
  capabilities({ resolutions: ["1K", "2K"], qualities: ["low", "medium", "high", "xhigh"] });
  await processQueuedTasks(4);
  assert.equal(upstream.requests.length, 0);
  assert.match(db.getGenerationTask(removedTier.id)?.error_message ?? "", /不支持本次选择的尺寸 2880x2880/);
  assert.match(db.getGenerationTask(removedQuality.id)?.error_message ?? "", /不支持本次选择的画质 max/);
  assert.deepEqual(outcome(user.id), refunded);

  // 换算规则变了但原尺寸仍然合法：按原尺寸发送
  const kept = choose("1K", "high", "1024x1024");
  capabilities({ pixels: { ...flexible.pixels, multipleOf: 256, minPixels: 0 }, customSize: false });
  await processQueuedTasks(1);
  assert.equal(db.getGenerationTask(kept.id)?.status, "succeeded");
  const { quality, size } = upstream.requests[0];
  assert.deepEqual([size, quality], ["1024x1024", "high"]);
});

test("real cost is only recorded for the channel that published the prices", async () => {
  const usage = { output_tokens: 5000, input_tokens_details: { text_tokens: 100, image_tokens: 0 } };
  let gatewayDown = true;
  const gateway = await startUpstream(() => (gatewayDown ? { status: 503, body: {} } : { body: { data: [{ b64_json: png }], usage } }));
  const relay = await startUpstream(() => ({ body: { data: [{ b64_json: png }], usage }, headers: { "x-litellm-response-cost": "0.9" } }));
  useChannels(gateway.url, relay.url);
  const metadata = parseGatewayMetadata({ mode: "image_generation", pricing: { input_text_per_mtok: 5, output_image_per_mtok: 30 } });
  const [model] = catalog.importChannelModels("c0", [{ name: "gpt-image-2", metadata }]).imported;
  assert.equal(catalog.importChannelModels("c1", [{ name: "gpt-image-2", metadata: null }]).linked, 1);
  assert.equal(catalog.getImageModel(model.id)?.gatewayChannelId, "c0");

  const user = createUser(1000);
  const finance = (taskId: string) => {
    const row = db.getDb().prepare("SELECT channel_id, channel_name, upstream_cost_usd FROM task_finance WHERE task_id = ?").get(taskId);
    return Object.values(row ?? {});
  };
  const input = { quantity: 1, costPerImage: 0.02 };
  const viaRelay = createTask(user.id, model.id, input);
  await processQueuedTasks(1);
  assert.deepEqual(finance(viaRelay.id), ["c1", "渠道1", null]);
  assert.equal(db.getAdminStats().finance.month.upstreamCostUsd, 0.02, "中转渠道按后台填写的单张成本估算");

  gatewayDown = false;
  const viaGateway = createTask(user.id, model.id, input);
  await processQueuedTasks(1);
  assert.deepEqual(finance(viaGateway.id), ["c0", "渠道0", 0.1505]);
});

test("finance statistics survive deleting the conversation, even for costs reported afterwards", () => {
  const user = createUser(1000);
  const model = addModel();
  const done = createTask(user.id, model.id, { quantity: 1 });
  const running = createTask(user.id, model.id, { quantity: 1 });
  db.claimQueuedTasks(2);
  const usage = (costUsd: number) => ({ costUsd, tokens: null, channel: { id: "c0", name: "渠道0" } });
  db.recordTaskUpstreamUsage(done.id, usage(0.15));
  db.completeTask(done.id, [{ id: "img_1", filePath: "a.png", width: 1, height: 1, pixels: null }]);
  const before = db.getAdminStats();
  db.deleteConversationWithGeneratedImages(done.conversation_id!);
  assert.deepEqual(db.getAdminStats().finance, before.finance);
  assert.deepEqual(db.getAdminStats().today, { ...before.today });

  db.deleteConversationWithGeneratedImages(running.conversation_id!);
  db.recordTaskUpstreamUsage(running.id, usage(0.05));
  const { models, month } = db.getAdminStats().finance;
  assert.deepEqual([month.credits, Number(month.upstreamCostUsd.toFixed(4)), models[0].tasks, models[0].images], [100, 0.2, 2, 1]);
});

test("upgrading an existing credits database backfills finance rows and gateway channels once", () => {
  useChannels("https://gateway.test/v1", "https://relay.test/v1");
  const metadata = parseGatewayMetadata({ pricing: { output_image_per_mtok: 30 } });
  const binding = (channelId: string) => ({ channelId, upstreamModel: null });
  const official = addModel({ gateway: metadata, channels: [binding("c0"), binding("c1")], price: { usage: false, base: 9, cells: { "high|1K": 9 }, auto: null, referenceSurcharge: 1 } });
  const relay = addModel({ channels: [binding("c1")], price: { usage: false, base: 3, cells: {}, auto: null, referenceSurcharge: 0 } });
  const user = createUser(2900);
  const task = createTask(user.id, relay.id, { quantity: 1, creditsPerImage: 3 });
  db.claimQueuedTasks(1);
  db.completeTask(task.id, [{ id: "img_1", filePath: "a.png", width: 1, height: 1, pixels: null }]);
  const ledger = () => db.listCreditEntries({ page: 1, pageSize: 50 });
  const before = { ledger: ledger(), funds: db.getUserFunds(user.id), prices: [official.price, relay.price] };
  db.closeDb();

  // 还原升级前的结构：没有 task_finance 和 gateway_channel_id，成本记在任务上
  const raw = new DatabaseSync(appConfig.databasePath);
  raw.exec(`
    DROP TABLE task_finance;
    ALTER TABLE image_models DROP COLUMN gateway_channel_id;
    UPDATE generation_tasks SET upstream_cost_usd = 0.07, upstream_image_tokens_out = 9;
  `);
  raw.close();

  const channelOf = (id: string) => catalog.getImageModel(id)?.gatewayChannelId;
  for (const attempt of ["升级", "再次启动"]) {
    assert.deepEqual([channelOf(official.id), channelOf(relay.id)], ["c0", null], attempt);
    const { month } = db.getAdminStats().finance;
    assert.deepEqual([month.credits, month.upstreamCostUsd, month.measuredTasks, month.succeededTasks], [3, 0.07, 1, 1], attempt);
    const prices = [official.id, relay.id].map((id) => catalog.getImageModel(id)?.price);
    // 流水会显示任务的上游成本，因此与迁移过来的成本一致；其余不变
    const { entries, total } = before.ledger;
    const expected = { ...before, ledger: { total, entries: entries.map((entry) => (entry.taskId ? { ...entry, upstreamCostUsd: 0.07 } : entry)) } };
    assert.deepEqual({ ledger: ledger(), funds: db.getUserFunds(user.id), prices }, expected, attempt);
    db.closeDb();
  }
});
