import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { isBootstrapTokenAccepted } from "../lib/auth";
import { isRetryableChannelResponse } from "../lib/channel-error";
import { appConfig } from "../lib/config";
import * as db from "../lib/db";
import { readBodyWithLimit } from "../lib/http";
import { createImageModels } from "../lib/image-models";
import { callImageModel } from "../lib/image-provider";
import { resolveModelPreset } from "../lib/model-presets";
import { assertQueueAvailable } from "../lib/permissions";
import { clientIpFromRequest, consumeRateLimit } from "../lib/rate-limit";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";
const defaults = { ...appConfig };
let workspace = "";
const servers: Server[] = [];

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "image-studio-hardening-test-"));
  Object.assign(appConfig, defaults, {
    databasePath: path.join(workspace, "app.db"), imageStorageDir: workspace, imageApiBaseUrl: "", imageApiKey: "",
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

function createUser(email: string) {
  return db.createUser({ email, name: email, passwordHash: "x", role: "member", groupId: null, monthlyQuota: 1000 });
}

function createTask(userId: string | null, quantity = 1, creditsPerImage = 0) {
  return db.createGenerationTask({
    userId, mode: "text_to_image", prompt: "p", negativePrompt: null, size: "auto", quantity, creditsPerImage,
    templateId: null, sourceImageId: null, referenceStrength: 0.6, styleStrength: 0.7,
  });
}

test("the bootstrap token only guards the very first account", () => {
  assert.equal(isBootstrapTokenAccepted(null), true);
  appConfig.adminBootstrapToken = "s3cret";
  assert.equal(db.getPublicSiteSettings().bootstrapTokenRequired, true);
  assert.equal(isBootstrapTokenAccepted(null), false);
  assert.equal(isBootstrapTokenAccepted("wrong"), false);
  assert.equal(isBootstrapTokenAccepted("s3cret"), true);
  createUser("first@example.test");
  assert.equal(isBootstrapTokenAccepted(null), true);
  assert.equal(db.getPublicSiteSettings().bootstrapTokenRequired, false);
});

test("only the trusted proxy header identifies clients when configured", () => {
  const headers = new Headers({ "x-forwarded-for": "6.6.6.6", "cf-connecting-ip": "1.2.3.4" });
  assert.equal(clientIpFromRequest({ headers }), "6.6.6.6");
  appConfig.trustedProxyIpHeader = "CF-Connecting-IP";
  assert.equal(clientIpFromRequest({ headers }), "1.2.3.4");
  assert.equal(clientIpFromRequest({ headers: new Headers({ "x-forwarded-for": "6.6.6.6" }) }), "unknown");
});

test("fixed-window rate limit counts per key and resets", async () => {
  consumeRateLimit("a", 2, "太快", 50);
  consumeRateLimit("a", 2, "太快", 50);
  consumeRateLimit("b", 2, "太快", 50);
  assert.throws(() => consumeRateLimit("a", 2, "太快", 50), { status: 429 });
  await new Promise((resolve) => setTimeout(resolve, 70));
  assert.doesNotThrow(() => consumeRateLimit("a", 2, "太快", 50));
  for (let index = 0; index < 5; index += 1) {
    consumeRateLimit("unlimited", 0, "太快");
  }
});

test("oversized bodies are rejected with and without Content-Length", async () => {
  const request = (size: number) => new Request("http://x.test", { method: "POST", body: new Uint8Array(size) });
  assert.equal((await readBodyWithLimit(request(10), 10, "过大")).byteLength, 10);
  await assert.rejects(readBodyWithLimit(request(11), 10, "过大"), { status: 413, message: "过大" });
  const declared = new Request("http://x.test", { method: "POST", body: "x", headers: { "content-length": "999" } });
  await assert.rejects(readBodyWithLimit(declared, 10, "过大"), { status: 413 });
});

test("the queue limit counts queued and processing tasks per user", () => {
  appConfig.maxActiveTasksPerUser = 2;
  const user = createUser("queue@example.test");
  const other = createUser("other@example.test");
  createTask(user.id);
  createTask(user.id);
  db.claimQueuedTasks(1);
  assert.throws(() => assertQueueAvailable(user), { status: 429 });
  assert.doesNotThrow(() => assertQueueAvailable(other));
  db.cancelGenerationTask(db.listGenerationTasks({ userId: user.id, isAdmin: false, statuses: ["queued"], limit: 1 })[0].id);
  assert.doesNotThrow(() => assertQueueAvailable(user));
});

test("stuck tasks fail and release quota, tasks with a heartbeat survive", () => {
  const user = createUser("stuck@example.test");
  const stuck = createTask(user.id, 4, 10);
  const alive = createTask(user.id, 1, 10);
  const queued = createTask(user.id, 1, 10);
  db.claimQueuedTasks(2);
  const old = new Date(Date.now() - 3_600_000).toISOString();
  db.getDb().prepare("UPDATE generation_tasks SET started_at = ?").run(old);
  db.touchTaskHeartbeat(alive.id);
  assert.equal(db.failStuckTasks(360_000), 1);
  assert.equal(db.getGenerationTask(stuck.id)?.status, "failed");
  assert.equal(db.getGenerationTask(alive.id)?.status, "processing");
  assert.equal(db.getGenerationTask(queued.id)?.status, "queued");
  assert.equal(db.getUserFunds(user.id).allowanceUsed, 20);
});

test("classifies which responses may switch channel", () => {
  for (const status of [401, 402, 403, 408, 429, 500, 502, 503, 504]) {
    assert.equal(isRetryableChannelResponse(status, "upstream error"), true, String(status));
  }
  for (const status of [400, 404, 413, 422]) {
    assert.equal(isRetryableChannelResponse(status, "bad request"), false, String(status));
  }
  assert.equal(isRetryableChannelResponse(403, '{"code":"content_policy_violation"}'), false);
  assert.equal(isRetryableChannelResponse(500, "blocked by content filter"), false);
});

type Reply = { status: number; body: unknown } | "hang" | "drop";

async function startChannel(reply: (count: number) => Reply): Promise<{ url: string; calls: () => number }> {
  let count = 0;
  const server = createServer((request, response) => {
    request.resume();
    count += 1;
    const result = reply(count);
    if (result === "drop") {
      request.socket.destroy();
    } else if (result !== "hang") {
      response.writeHead(result.status, { "Content-Type": "application/json" });
      response.end(JSON.stringify(result.body));
    }
  });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, calls: () => count };
}

const success: Reply = { status: 200, body: { data: [{ b64_json: png }] } };
const failure = (status: number, message = "error"): Reply => ({ status, body: { error: { message } } });

async function runWithChannels(first: (count: number) => Reply, quantity = 1, second: Reply = success) {
  const primary = await startChannel(first);
  const backup = await startChannel(() => second);
  db.saveImageProviderChannels([
    { name: "主", enabled: true, priority: 1, baseUrl: primary.url, apiKey: "k" },
    { name: "备", enabled: true, priority: 2, baseUrl: backup.url, apiKey: "k" },
  ]);
  createImageModels([{
    apiModel: "flux-pro", displayName: "FLUX", vendor: "", description: "", enabled: true, isDefault: true,
    costPerImage: 0, capabilities: resolveModelPreset("flux-pro").capabilities, channels: [],
  }]);
  const outcome = await callImageModel(createTask(null, quantity), []).then(
    ({ images }) => images.length,
    (error: Error) => error.message,
  );
  return { outcome, primary: primary.calls(), backup: backup.calls() };
}

test("fails over on channel faults", async () => {
  assert.deepEqual(await runWithChannels(() => failure(500)), { outcome: 1, primary: 1, backup: 1 });
});

test("fails over on dropped connections", async () => {
  const result = await runWithChannels(() => "drop");
  assert.deepEqual([result.outcome, result.backup], [1, 1]);
});

test("fails over on timeouts", async () => {
  appConfig.imageRequestTimeoutMs = 300;
  assert.deepEqual(await runWithChannels(() => "hang"), { outcome: 1, primary: 1, backup: 1 });
});

test("does not fail over on request or content-policy rejections", async () => {
  const rejected = await runWithChannels(() => failure(400, "content_policy_violation"));
  assert.deepEqual([rejected.primary, rejected.backup], [1, 0]);
  assert.match(String(rejected.outcome), /主：/);
});

test("keeps images already produced when switching channel", async () => {
  // 并发 2：第一个请求成功、其余失败，备用渠道只应补 3 张
  const result = await runWithChannels((count) => (count === 1 ? success : failure(503)), 4);
  assert.deepEqual(result, { outcome: 4, primary: 2, backup: 3 });
});

test("downloads expiring URLs regardless of content type and keeps only the requested number of images", async (context) => {
  const originalFetch = globalThis.fetch;
  let downloads = 0;
  context.mock.method(globalThis, "fetch", async (input: string | URL | Request, init?: RequestInit) => {
    // 公网 IP 字面量：通过内网地址检查，但不会真正发出请求
    if (String(input).startsWith("https://203.0.113.10/")) {
      downloads += 1;
      return new Response(Buffer.from(png, "base64"), { headers: { "content-type": "application/octet-stream" } });
    }
    return originalFetch(input, init);
  });
  const reply: Reply = {
    status: 200,
    body: { data: [{ url: "https://203.0.113.10/a?sig=1" }, { b64_json: png }, { url: `data:image/png;base64,${png}` }] },
  };
  const result = await runWithChannels(() => reply, 4);
  assert.deepEqual([result.outcome, result.primary, downloads], [4, 2, 2]);
});

test("reports every channel that was tried, not only the last one", async () => {
  const mixed = await runWithChannels(() => failure(503, "relay down"), 1, failure(404, "model not found"));
  assert.match(String(mixed.outcome), /^已依次尝试 2 个渠道。主：.*503.*；备：.*模型不存在/);
  assert.deepEqual([mixed.primary, mixed.backup], [1, 1]);
});

test("a single failing channel keeps its original message", async () => {
  const result = await runWithChannels(() => failure(400, "bad prompt"));
  assert.match(String(result.outcome), /^主：/);
});
