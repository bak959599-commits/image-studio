// 按量计费的完整流程：真实的接口处理函数和 worker，加上本地模拟上游。
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import * as adminLedgerRoute from "../app/api/admin/credits/ledger/route";
import * as messagesRoute from "../app/api/conversations/[id]/messages/route";
import * as ledgerRoute from "../app/api/credits/ledger/route";
import * as tasksRoute from "../app/api/generation-tasks/route";
import { createUserSession, sessionCookieName } from "../lib/auth";
import { appConfig } from "../lib/config";
import * as db from "../lib/db";
import { parseGatewayMetadata } from "../lib/gateway-metadata";
import * as catalog from "../lib/image-models";
import { requestTextTokens } from "../lib/image-request";
import type { RequestText } from "../lib/image-request";
import { quotePrice } from "../lib/pricing";
import type { PriceRequest } from "../lib/pricing";
import { processQueuedTasks } from "../lib/queue";
import { auditTask } from "../lib/reconcile";
import { estimateTextTokens } from "../lib/token-model";
import type { PublicImageModel, PublicTask } from "../lib/types";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const vectors = JSON.parse(readFileSync(path.join(__dirname, "../../gateway/tests/token_vectors.json"), "utf8"));
const defaults = { ...appConfig };
const servers: Server[] = [];
let workspace = "";
let userId = "";

const info = (extra = {}) => ({
  mode: "image_generation", provider: "openai", provider_label: "OpenAI", edit: true, size_mode: "pixels", min_pixels: 655360, max_pixels: 8294400,
  max_side: 3840, side_multiple: 16, max_aspect_ratio: 3, max_reference_images: 16, qualities: ["low", "medium", "high", "xhigh", "max", "auto"],
  pricing: {
    currency: "USD", input_text_per_mtok: 5, input_image_per_mtok: 8, output_image_per_mtok: 30,
    per_image: [{ quality: "medium", size: "1024x1024", usd: 0.01317 }], token_model: vectors.token_models["gpt-image-2.5"], ...extra,
  },
});
const name = "openai/gpt-image-2.5-flare";

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "image-studio-usage-test-"));
  Object.assign(appConfig, defaults, {
    databasePath: path.join(workspace, "app.db"), imageStorageDir: path.join(workspace, "images"), imageApiBaseUrl: "", imageApiKey: "",
  });
  userId = db.createUser({ email: "u@example.test", name: "u", passwordHash: "x", role: "admin", groupId: null, monthlyQuota: 0 }).id;
  db.adjustUserBalance({ userId, amount: 1000, note: "充值", actorId: userId });
  db.setAppSetting("usd_cny_rate", "6.8");
  db.setAppSetting("price_markup", "1.8");
  db.setAppSetting("image_concurrency", "4");
});

afterEach(() => {
  db.closeDb();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  rmSync(workspace, { force: true, recursive: true });
});

interface Reply { status?: number; images?: number; cost?: number; usage?: unknown }

async function startUpstream(reply: (count: number) => Reply) {
  const prompts: string[] = [];
  const server = createServer(async (request, response) => {
    const body = await new Response(request as unknown as ReadableStream, { headers: { "content-type": request.headers["content-type"] ?? "" } });
    prompts.push(String(request.headers["content-type"]?.startsWith("multipart/") ? (await body.formData()).get("prompt") : (await body.json()).prompt));
    const { cost, images = 1, status = 200, usage } = reply(prompts.length);
    response.writeHead(status, { "Content-Type": "application/json", ...(cost === undefined ? {} : { "x-litellm-response-cost": String(cost) }) });
    response.end(JSON.stringify(status === 200 ? { data: Array.from({ length: images }, () => ({ b64_json: png })), usage } : { error: { message: status === 400 ? "content_policy_violation" : "unavailable" } }));
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, prompts };
}

function saveChannels(...urls: string[]): void {
  db.saveImageProviderChannels(urls.map((baseUrl, index) => ({ id: `c${index}`, name: `渠道${index}`, enabled: true, priority: index + 1, baseUrl, apiKey: "k" })));
}

/** 从渠道 c0 导入官方模型并切换为按量计费 */
function usageModel(maxN = 4) {
  const [model] = catalog.importChannelModels("c0", [{ name, metadata: parseGatewayMetadata(info()) }]).imported;
  catalog.updateImageModel(model.id, { capabilities: { ...model.capabilities, maxN }, price: { ...model.price, referenceSurcharge: 10 } });
  return catalog.updateImageModels([model.id], {}, { usagePricing: true })[0];
}

function request(method: string, url: string, body?: unknown): NextRequest {
  return new NextRequest(`http://x.test${url}`, {
    method,
    headers: { cookie: `${sessionCookieName()}=${createUserSession(userId).token}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
}

const base = { mode: "text_to_image" as const, prompt: "一只猫，cinematic lighting", negativePrompt: "模糊", referenceStrength: 0.6, styleStrength: 0.7 };
const choice = { size: "ecommerce_main_1_1", resolution: "768x1360", quality: "medium", quantity: 1 };

/** 浏览器显示的报价：只用公开的模型数据计算 */
function browserQuote(modelId: string, text: RequestText, input: Partial<PriceRequest> = {}): number {
  const model = JSON.parse(JSON.stringify(catalog.toPublicImageModel(catalog.getImageModel(modelId)!))) as PublicImageModel;
  const textTokens = requestTextTokens(text, model.capabilities);
  const quote = quotePrice(model.price, model.capabilities, { ...choice, referenceCount: 0, ...input, textTokens }, model.usageRates);
  assert.equal(quote.error, null);
  return quote.error === null ? quote.total : 0;
}

async function submit(modelId: string, input: object = {}): Promise<PublicTask> {
  const response = await tasksRoute.POST(request("POST", "/api/generation-tasks", { ...base, ...choice, modelId, ...input }));
  const body = await response.json();
  assert.equal(response.status, 201, body.error);
  return body.task;
}

const balance = () => db.getUserFunds(userId).balance;
const entriesOf = (taskId: string) => db.listCreditEntries({ page: 1, pageSize: 50 }).entries.filter((entry) => entry.taskId === taskId);
const cost = (imageTokens: number, textTokens: number) => (imageTokens * 30 + textTokens * 5) / 1e6;

test("the quote is reserved, the actual cost is charged, and the ledger keeps both", async () => {
  saveChannels((await startUpstream(() => ({ cost: cost(256, 300) }))).url);
  const model = usageModel();
  const prompt = "樱花树下的咖啡馆，".repeat(60);
  const quoted = browserQuote(model.id, { ...base, prompt });
  const task = await submit(model.id, { prompt, expectedCredits: quoted });
  assert.deepEqual([task.creditsQuoted, task.creditsCharged, task.usagePriced, balance()], [quoted, quoted, true, 1000 - quoted]);

  // 提交后修改汇率和加价，不影响已经确认的任务
  db.setAppSetting("price_markup", "5");
  await processQueuedTasks(1);
  const charged = 12; // $0.00918 × 1224 = 11.2
  assert.equal(quoted, 14);
  const done = db.toPublicTask(db.getGenerationTask(task.id)!, db.getTaskImages(task.id));
  assert.deepEqual([done.status, done.creditsCharged, done.creditsQuoted, done.images?.[0].taskCredits], ["succeeded", charged, quoted, charged]);
  assert.equal(balance(), 1000 - charged);

  const [refund, consume] = entriesOf(task.id);
  assert.deepEqual([consume.credits, refund.credits, refund.note], [-quoted, quoted - charged, `按实际用量结算 ${charged}（预计 ${quoted}），退回差额`]);
  assert.deepEqual([consume.taskQuoted, consume.taskCharged, consume.usagePriced, consume.upstreamCostUsd], [quoted, charged, true, cost(256, 300)]);
  // 用户看得到报价和实收，看不到上游成本；管理员都能看到
  const own = await (await ledgerRoute.GET(request("GET", "/api/credits/ledger"))).json();
  assert.ok(own.entries.every((entry: { upstreamCostUsd: number | null }) => entry.upstreamCostUsd === null) && own.usdCnyRate === undefined);
  const admin = await (await adminLedgerRoute.GET(request("GET", "/api/admin/credits/ledger"))).json();
  assert.deepEqual([admin.usdCnyRate, admin.entries.find((entry: { type: string }) => entry.type === "consume").upstreamCostUsd], [6.8, cost(256, 300)]);

  // 删除会话后仍可核对
  db.deleteConversationWithGeneratedImages(task.conversationId!);
  const [, kept] = entriesOf(task.id);
  assert.deepEqual([kept.taskQuoted, kept.taskCharged, kept.upstreamCostUsd, kept.images, Boolean(kept.modelName)], [quoted, charged, cost(256, 300), 1, true]);
  const { month } = db.getAdminStats().finance;
  assert.deepEqual([month.credits, month.upstreamCostUsd, month.measuredTasks], [charged, cost(256, 300), 1]);
});

test("token usage is priced with the published rates when the cost header is missing", async () => {
  const usage = { input_tokens: 247, output_tokens: 256, input_tokens_details: { text_tokens: 247, image_tokens: 0 } };
  saveChannels((await startUpstream(() => ({ usage }))).url);
  const model = usageModel();
  const task = await submit(model.id, { prompt: "很长的提示词".repeat(60) });
  await processQueuedTasks(1);
  assert.equal(db.getGenerationTask(task.id)?.credits_charged, 11); // $0.008915
});

for (const [title, reply] of [
  ["a cost above the quote is capped at the quote", { cost: 0.5 }],
  ["an unknown cost is charged at the quote", {}],
  ["a zero cost means unknown, not free", { cost: 0 }],
] as const) {
  test(title, async () => {
    saveChannels((await startUpstream(() => reply)).url);
    const task = await submit(usageModel().id);
    await processQueuedTasks(1);
    assert.equal(db.getGenerationTask(task.id)?.credits_charged, task.creditsQuoted);
    assert.equal(balance(), 1000 - task.creditsQuoted!);
    assert.deepEqual(entriesOf(task.id).map((entry) => entry.type), ["consume"]);
  });
}

test("several images settle on the cost of the whole request", async () => {
  saveChannels((await startUpstream(() => ({ images: 4, cost: cost(256 * 4, 22) }))).url);
  const task = await submit(usageModel().id, { quantity: 4 });
  await processQueuedTasks(1);
  const row = db.getGenerationTask(task.id);
  // 文字只计了一次，因此少于四张的报价
  assert.deepEqual([row?.image_count, row?.credits_charged], [4, Math.ceil(cost(1024, 22) * 1224)]);
  assert.ok(row!.credits_charged! < task.creditsQuoted!);
});

test("partial success is capped at the quote for the delivered images", async () => {
  const settle = async (each: number) => {
    saveChannels((await startUpstream((count) => (count === 4 ? { status: 400 } : { cost: each }))).url);
    const model = catalog.listImageModels().find((item) => item.apiModel === name) ?? usageModel(1);
    const task = await submit(model.id, { quantity: 4, prompt: "樱花树下的咖啡馆，".repeat(30) });
    await processQueuedTasks(1);
    const row = db.getGenerationTask(task.id)!;
    assert.deepEqual([row.status, row.image_count], ["succeeded", 3]);
    return [row.credits_charged, Math.ceil(row.credits_per_image! * 3 - 1e-9), entriesOf(task.id)[0].note];
  };
  const [charged, quoted, note] = await settle(cost(256, 22));
  assert.equal(charged, Math.ceil(3 * cost(256, 22) * 1224));
  assert.equal(note, `实际返回 3 张，按实际用量结算 ${charged}（预计 ${quoted}），退回差额`);
  const [capped, limit] = await settle(0.2);
  assert.equal(capped, limit);
});

test("a failed task is refunded in full and its cost is still recorded", async () => {
  saveChannels((await startUpstream(() => ({ status: 400 }))).url);
  const task = await submit(usageModel().id);
  await processQueuedTasks(1);
  assert.deepEqual([db.getGenerationTask(task.id)?.status, db.getGenerationTask(task.id)?.credits_charged, balance()], ["failed", 0, 1000]);
  assert.deepEqual(entriesOf(task.id).map((entry) => [entry.type, entry.credits]), [["refund", task.creditsQuoted], ["consume", -task.creditsQuoted!]]);
});

test("a relay's reported cost is never used, even for a usage-priced model", async () => {
  const gateway = await startUpstream(() => ({ status: 503 }));
  const relay = await startUpstream(() => ({ cost: 0.000001, usage: { output_tokens: 1 } }));
  saveChannels(gateway.url, relay.url);
  const model = usageModel();
  catalog.importChannelModels("c1", [{ name, metadata: null }]);
  const task = await submit(model.id);
  await processQueuedTasks(1);
  assert.deepEqual([gateway.prompts.length, relay.prompts.length], [1, 1]);
  assert.equal(db.getGenerationTask(task.id)?.credits_charged, task.creditsQuoted);
  assert.equal(entriesOf(task.id)[0].upstreamCostUsd, null);
});

test("browser, server and worker agree on the text that is priced, including fixed prompts and references", async () => {
  const upstream = await startUpstream(() => ({ cost: cost(256, 22) }));
  saveChannels(upstream.url);
  const model = usageModel();
  const task = await submit(model.id);
  await processQueuedTasks(1);
  const conversationId = task.conversationId!;
  db.updateConversationFixedPrompt(conversationId, { enabled: true, fixedPrompt: "统一处理成白底电商主图， soft light" });
  const reference = db.createGeneratedImage({ taskId: task.id, filePath: db.getTaskImages(task.id)[0].file_path, width: 1, height: 1, prompt: "p", mode: "text_to_image", templateId: null });

  const text = { ...base, mode: "image_to_image" as const, prompt: " 换成蓝色 ", fixedPrompt: db.getConversation(conversationId)!.fixed_prompt };
  for (const extra of [[], [reference.id]]) {
    const expected = browserQuote(model.id, { ...text, hasExtraReferences: extra.length > 0 }, { referenceCount: 1 + extra.length });
    const response = await messagesRoute.POST(
      request("POST", "/messages", {
        ...choice, modelId: model.id, prompt: text.prompt, negativePrompt: base.negativePrompt, sourceImageId: db.getTaskImages(task.id)[0].id,
        referenceImageId: extra[0] ?? null, referenceImageIds: extra, referenceStrength: 0.6, styleStrength: 0.7, expectedCredits: expected,
      }),
      { params: Promise.resolve({ id: conversationId }) },
    );
    const body = await response.json();
    assert.equal(response.status, 201, body.error);
    assert.equal(body.task.creditsQuoted, expected);
    await processQueuedTasks(1);
    const sent = upstream.prompts.at(-1)!;
    assert.ok(sent.includes("统一处理成白底电商主图") && sent.includes("避免出现：模糊") && sent.includes("参考强度"));
    assert.equal(estimateTextTokens(sent), requestTextTokens({ ...text, hasExtraReferences: extra.length > 0 }, model.capabilities));
  }

  // 价格涨了而页面还是旧价格：拒绝，而不是按新价格扣费
  db.setAppSetting("price_markup", "3");
  const stale = await tasksRoute.POST(request("POST", "/api/generation-tasks", { ...base, ...choice, modelId: model.id, expectedCredits: 11 }));
  assert.equal(stale.status, 409);
});

const audit = () => new Map(db.listTaskAudit("2000-01-01").map((row) => [row.task_id, auditTask(row)]));

test("every charge equals the upstream cost plus the markup, across sizes, qualities, prompts and references", async () => {
  // 上游按共用测试数据里的真实 token 数计费；文字用 o200k 的真实 token 数，参考图每张 1000
  const fixture = JSON.parse(readFileSync(path.join(__dirname, "fixtures/prompt-tokens.json"), "utf8")) as { samples: Array<[string, number, string]> };
  const pick = (group: string, index = 0) => fixture.samples.filter((sample) => sample[2] === group).at(index)!;
  const prompts = [
    pick("short English"), pick("short Chinese"), pick("long English 3k-10k"), pick("long English 3k-10k", -1), pick("long Chinese 3k-10k"),
    pick("long Chinese 3k-10k", -1), pick("mixed 1k-10k"), pick("mixed 1k-10k", -1), pick("ALL CAPS", -1), pick("code and links"),
  ];
  assert.ok(prompts.some(([text]) => text.length > 9_500));
  const vector = (quality: string, width: number, height: number): number =>
    vectors.vectors.find((item: { family: string; quality: string; width: number; height: number }) =>
      item.family === "gpt-image-2.5" && item.quality === quality && item.width === width && item.height === height).tokens;
  const outputs = [
    ["medium", 768, 1360], ["high", 1024, 1536], ["low", 1024, 1024], ["medium", 1024, 1024], ["high", 2048, 2048], ["xhigh", 2560, 1440], ["max", 3840, 2160],
  ] as const;

  let usage = { text: 0, imageIn: 0, imageOut: 0 };
  let withHeader = true;
  const usd = () => (usage.text * 5 + usage.imageIn * 8 + usage.imageOut * 30) / 1e6;
  saveChannels((await startUpstream(() => ({
    cost: withHeader ? usd() : undefined,
    usage: { input_tokens: usage.text + usage.imageIn, output_tokens: usage.imageOut, input_tokens_details: { text_tokens: usage.text, image_tokens: usage.imageIn } },
  }))).url);
  const model = usageModel();
  db.adjustUserBalance({ userId, amount: 1_000_000, note: "充值", actorId: userId });
  // 图生图的主图和参考图
  const seed = await submit(model.id);
  usage = { text: 22, imageIn: 0, imageOut: 256 };
  await processQueuedTasks(1);
  const source = () => db.createGeneratedImage({ taskId: seed.id, filePath: db.getTaskImages(seed.id)[0].file_path, width: 1, height: 1, prompt: "p", mode: "text_to_image", templateId: null }).id;
  const sources = [source(), source(), source()];

  let checked = 0;
  for (const [index, [prompt, promptTokens]] of prompts.entries()) {
    for (const [quality, width, height] of outputs) {
      const references = [0, 1, 3][checked % 3];
      withHeader = checked % 2 === 0; // 一半没有成本响应头，用 token × 公布的单价
      // 6 是账单里固定多出的 token；图生图说明约 60
      usage = { text: promptTokens + 6 + (references ? 60 : 0), imageIn: references * 1000, imageOut: vector(quality, width, height) };
      const before = balance();
      const task = await submit(model.id, {
        prompt, negativePrompt: null, quality, resolution: `${width}x${height}`, mode: references ? "image_to_image" : "text_to_image",
        ...(references ? { sourceImageId: sources[0], sourceImageIds: references > 1 ? sources : undefined } : {}),
      });
      assert.equal(before - balance(), task.creditsQuoted, "预扣的就是预计费用");
      await processQueuedTasks(1);
      const charged = db.getGenerationTask(task.id)!.credits_charged!;
      const label = `prompt ${index} ${quality} ${width}x${height} ref ${references}`;
      assert.equal(charged, Math.ceil(Number((usd() * 1224).toFixed(9))), label);
      assert.ok(task.creditsQuoted! >= charged, `${label}: 预计 ${task.creditsQuoted} < ${charged}`);
      assert.equal(before - balance(), charged, label);
      assert.deepEqual([audit().get(task.id)?.result, audit().get(task.id)?.difference], ["matched", 0], label);
      checked += 1;
    }
  }
  assert.equal(checked, 70);
  const { month } = db.getAdminStats().finance;
  assert.deepEqual([month.usageTasks, month.cappedTasks, month.shortfallCredits], [71, 0, 0]);
});

test("the audit explains every difference and the finance page counts what was not charged", async () => {
  const replies: Reply[] = [{ cost: 0.008915 }, { cost: 0.05 }, {}, { status: 400 }];
  const gateway = await startUpstream((count) => replies[count - 1] ?? { status: 503 });
  const relay = await startUpstream(() => ({ cost: 0.000001 }));
  saveChannels(gateway.url, relay.url);
  const model = usageModel(1);
  catalog.importChannelModels("c1", [{ name, metadata: null }]);
  const results = [];
  for (let index = 0; index < 5; index += 1) {
    const task = await submit(model.id, { prompt: "樱花树下的咖啡馆，".repeat(20) });
    await processQueuedTasks(1);
    results.push([task.creditsQuoted, audit().get(task.id)]);
  }
  const quoted = results[0][0] as number;
  assert.ok(quoted >= 11);
  assert.deepEqual(results.map(([, item]) => item), [
    { expected: 11, difference: 0, shortfall: 0, result: "matched" },
    { expected: 62, difference: quoted - 62, shortfall: 62 - quoted, result: "capped" }, // $0.05 × 1224 = 61.2
    { expected: null, difference: null, shortfall: 0, result: "unknown_cost" },
    { expected: 0, difference: 0, shortfall: 0, result: "refunded" },
    { expected: null, difference: null, shortfall: 0, result: "relay" },
  ]);
  const { month } = db.getAdminStats().finance;
  assert.deepEqual([month.usageTasks, month.cappedTasks, month.shortfallCredits], [4, 1, 62 - quoted]);

  // 实收被改动，且不能用上限解释时，标记为异常
  const [row] = db.listTaskAudit("2000-01-01");
  assert.equal(auditTask({ ...row, credits_charged: row.credits_charged + 1 }).result, "mismatch");
  assert.equal(auditTask({ ...row, credits_charged: 3 }).result, "mismatch");
});

test("models are switched explicitly, in bulk, and only when the channel publishes the formula", async () => {
  saveChannels("https://gateway.test/v1");
  const metadata = parseGatewayMetadata(info());
  const [flare, sunburst] = catalog.importChannelModels("c0", [name, "openai/gpt-image-2.5-sunburst"].map((item) => ({ name: item, metadata }))).imported;
  const [plain] = catalog.importChannelModels("c0", [{ name: "relay/other", metadata: parseGatewayMetadata({ ...info(), pricing: undefined }) }]).imported;
  assert.deepEqual([flare.price.usage, Object.keys(flare.price.cells).length > 0], [false, true], "导入时不会自动切换");
  catalog.updateImageModel(sunburst.id, { price: { usage: false, base: 7, cells: { "low|1K": 7 }, auto: null, referenceSurcharge: 10 } });
  const before = [flare.id, sunburst.id].map((id) => catalog.getImageModel(id)!.price);

  assert.throws(() => catalog.updateImageModels([flare.id, plain.id], {}, { usagePricing: true }), /没有用量计价数据/);
  assert.equal(catalog.getImageModel(flare.id)?.price.usage, false, "有一个不支持时全部不生效");

  catalog.updateImageModels([flare.id, sunburst.id], {}, { usagePricing: true });
  // 自动定价和刷新元数据都不会改变计价方式
  catalog.updateImageModels([flare.id], {}, { autoPrice: true });
  assert.equal(catalog.getImageModel(flare.id)?.price.usage, true);
  assert.equal(catalog.toPublicImageModel(catalog.getImageModel(sunburst.id)!).usageRates?.tokenModel.kind, "gpt_image_patches");
  assert.equal(catalog.toPublicImageModel(catalog.getImageModel(plain.id)!).usageRates, null);

  catalog.updateImageModels([flare.id, sunburst.id], {}, { usagePricing: false });
  assert.deepEqual([flare.id, sunburst.id].map((id) => catalog.getImageModel(id)!.price), before, "恢复后价格与切换前相同");
});

test("refreshing to pick up the formula keeps the qualities and tiers the admin turned off", () => {
  saveChannels("https://gateway.test/v1");
  const old = parseGatewayMetadata(info({ token_model: undefined }));
  const [model] = catalog.importChannelModels("c0", [{ name, metadata: old }]).imported;
  catalog.updateImageModel(model.id, { capabilities: { ...model.capabilities, qualities: ["low", "medium", "high"], resolutions: ["1K", "2K"] } });
  assert.equal("tokenModel" in (old.pricing ?? {}), false, "没有公式的元数据与升级前保存的完全相同");

  const metadata = parseGatewayMetadata(info());
  assert.deepEqual(catalog.previewGatewayRefresh(catalog.getImageModel(model.id)!, metadata), { fields: ["上游价格"], recommended: true });
  assert.equal(catalog.refreshFromGateway("c0", [{ name, metadata }]), 1);
  const { capabilities, gateway } = catalog.getImageModel(model.id)!;
  assert.deepEqual([capabilities.qualities, capabilities.resolutions, Boolean(gateway?.pricing?.tokenModel)], [["low", "medium", "high"], ["1K", "2K"], true]);
  // 网关真的增减了画质时才更新
  catalog.refreshFromGateway("c0", [{ name, metadata: parseGatewayMetadata({ ...info(), qualities: ["low", "medium"] }) }]);
  assert.deepEqual(catalog.getImageModel(model.id)?.capabilities.qualities, ["low", "medium"]);
});

test("upgrading adds the quote to existing finance rows once and changes nothing else", async () => {
  saveChannels((await startUpstream(() => ({ cost: 0.01 }))).url);
  const [model] = catalog.importChannelModels("c0", [{ name, metadata: parseGatewayMetadata(info()) }]).imported;
  catalog.updateImageModel(model.id, { price: { usage: false, base: 17, cells: { "medium|1K": 17 }, auto: null, referenceSurcharge: 10 } });
  const task = await submit(model.id);
  await processQueuedTasks(1);
  const snapshot = () => ({
    ledger: db.listCreditEntries({ page: 1, pageSize: 50 }).entries, funds: db.getUserFunds(userId), finance: db.getAdminStats().finance,
    price: catalog.getImageModel(model.id)?.price,
  });
  const before = snapshot();
  assert.deepEqual([before.ledger[0].taskQuoted, before.ledger[0].taskCharged, before.ledger[0].usagePriced], [17, 17, false], "定价表不按成本结算");
  db.closeDb();
  const raw = new DatabaseSync(appConfig.databasePath);
  raw.exec(`
    ALTER TABLE generation_tasks DROP COLUMN credits_per_usd;
    ALTER TABLE task_finance DROP COLUMN credits_per_usd;
    ALTER TABLE task_finance DROP COLUMN credits_quoted;
    UPDATE image_models SET price_json = json_remove(price_json, '$.usage');
  `);
  raw.close();
  for (const attempt of ["升级", "再次启动"]) {
    assert.deepEqual(snapshot(), before, attempt);
    assert.equal(db.getGenerationTask(task.id)?.credits_per_usd, null);
    db.closeDb();
  }
});
