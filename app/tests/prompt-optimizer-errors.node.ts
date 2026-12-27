// 提示词优化失败时，成员看到什么、服务器日志里有什么。通过接口测试，上游是本地的模拟服务。
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import * as route from "../app/api/prompt-optimizer/route";
import { createUserSession, sessionCookieName } from "../lib/auth";
import { appConfig } from "../lib/config";
import * as db from "../lib/db";
import { encryptToken } from "../lib/openai-oauth";

const apiKey = "sk-channel-key-0123456789";
const refreshToken = "sk-refresh-token-9876543210";
/** 上游原文里不该给成员看的东西：账号、请求编号，以及原样写回来的密钥 */
const leak = "org-acct-42 req_7f3a9";
const upstreamBody = JSON.stringify({ error: { message: `upstream says no for ${leak}\r\n\u001b[31mfake log line, key ${apiKey}` } });
const workspace = mkdtempSync(path.join(tmpdir(), "image-studio-optimizer-test-"));
const originalFetch = globalThis.fetch;
const originalError = console.error;

let cookie = "";
let requests: string[] = [];
let answers: Record<string, (response: ServerResponse) => void> = {};
let logged: string[] = [];
const server = createServer((request: IncomingMessage, response: ServerResponse) => {
  const endpoint = request.url?.replace("/v1/", "") ?? "";
  requests.push(endpoint);
  request.resume().on("end", () => answers[endpoint](response));
});

const answer = (status: number, body: string) => (response: ServerResponse): void => void response.writeHead(status, { "Content-Type": "application/json" }).end(body);
const refused = (status: number) => answer(status, upstreamBody);
const optimized = answer(200, JSON.stringify({ choices: [{ message: { content: '{"prompt":"优化好了"}' } }] }));

before(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  Object.assign(appConfig, {
    databasePath: path.join(workspace, "app.db"), imageStorageDir: workspace, promptOptimizerRateLimitPerHour: 10_000, openaiOAuthTokenEncryptionKey: "test-encryption-key",
    imageApiBaseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, imageApiKey: apiKey,
  });
  const member = db.createUser({ email: "member@example.test", name: "成员", passwordHash: "x", role: "member", groupId: null, monthlyQuota: null });
  cookie = `${sessionCookieName()}=${createUserSession(member.id).token}`;
  console.error = (...parts: unknown[]) => void logged.push(parts.join(" "));
});
beforeEach(() => {
  [requests, answers, logged] = [[], {}, []];
  globalThis.fetch = originalFetch;
});
after(() => {
  console.error = originalError;
  server.close();
  db.closeDb();
  rmSync(workspace, { recursive: true, force: true, maxRetries: 5 });
});

async function optimize(): Promise<{ status: number; text: string; message: string; prompt?: string }> {
  const response = await route.POST(new NextRequest("http://localhost/api/prompt-optimizer", {
    method: "POST", headers: { host: "localhost", "content-type": "application/json", cookie },
    body: JSON.stringify({ prompt: "一张海报", mode: "text_to_image", sizeLabel: "1:1", templateName: null, templateDescription: null, variables: {} }),
  }));
  const text = await response.text();
  const { error, prompt } = JSON.parse(text) as { error?: string; prompt?: string };
  return { status: response.status, text, message: error ?? "", prompt };
}

/** 成员得到的是一句中文，不带上游的任何内容；日志是完整的一行，没有密钥 */
async function assertExplained(expected: RegExp, reasons: string[]): Promise<void> {
  const { message, status, text } = await optimize();
  assert.match(message, expected);
  assert.equal(status, 424, "不照搬上游的状态码");
  assert.doesNotMatch(text, /upstream|org-acct|req_7f3a9|sk-|Responses|Chat Completions|OAuth token|<html|ECONN/i);
  assert.equal(logged.length, 1, "只记一条");
  for (const reason of reasons) assert.ok(logged[0].includes(reason), `日志里要有“${reason}”：${logged[0]}`);
  assert.ok(!logged[0].includes(apiKey) && !/[\u0000-\u001f\u007f]/.test(logged[0]), logged[0]);
}

test("each kind of refusal is explained without repeating what the upstream said", async () => {
  const cases: Array<[status: number, expected: RegExp]> = [
    [429, /限制了使用次数，请过几分钟再试/], [401, /拒绝了请求，请联系管理员/], [402, /拒绝了请求，请联系管理员/], [403, /拒绝了请求，请联系管理员/],
    [500, /暂时不可用，请稍后再试/], [502, /暂时不可用，请稍后再试/], [503, /暂时不可用，请稍后再试/], [504, /太久没有答复/], [524, /太久没有答复/], [422, /没有接受这次请求/],
  ];
  for (const [status, expected] of cases) {
    [requests, logged] = [[], []];
    answers = { responses: refused(status), "chat/completions": optimized };
    await assertExplained(expected, [`Responses ${status}`, leak]);
    assert.deepEqual(requests, ["responses"], `${status} 不改用另一个接口`);
  }
});

test("400, 404 and 405 still fall back to chat completions, and both failures are logged", async () => {
  for (const status of [400, 404, 405]) {
    [requests, logged] = [[], []];
    answers = { responses: refused(status), "chat/completions": optimized };
    const { prompt, status: replied } = await optimize();
    assert.deepEqual([replied, prompt, requests, logged], [200, "优化好了", ["responses", "chat/completions"], []]);
  }
  for (const [status, expected] of [[404, /没有找到提示词优化用的模型或接口/], [400, /没有接受这次请求/], [429, /限制了使用次数/]] as const) {
    [requests, logged] = [[], []];
    answers = { responses: refused(404), "chat/completions": refused(status) };
    await assertExplained(expected, ["Responses 404", `Chat Completions ${status}`, leak]);
  }
});

test("an answer that is not JSON, or has no prompt in it, is not shown either", async () => {
  for (const [body, reason] of [[`<html>gateway ${leak}</html>`, "不是 JSON"], [upstreamBody, "没有提示词"], ["", "没有提示词"]]) {
    logged = [];
    answers = { responses: answer(200, body) };
    await assertExplained(/没有返回可用的内容，请再试一次/, [reason, ...(body ? [leak] : [])]);
  }
});

test("no answer at all", async () => {
  answers = { responses: (response) => void response.destroy() };
  await assertExplained(/连不上提示词优化服务/, ["Responses"]);
  logged = [];
  globalThis.fetch = () => Promise.reject(new TypeError("fetch failed", { cause: Object.assign(new Error("Headers Timeout Error"), { code: "UND_ERR_HEADERS_TIMEOUT" }) }));
  await assertExplained(/太久没有答复/, ["UND_ERR_HEADERS_TIMEOUT"]);
  // 密钥里混进了换行时，运行时的报错会把整个请求头写出来
  logged = [];
  globalThis.fetch = () => Promise.reject(new TypeError(`Headers.append: "Bearer ${apiKey}" is an invalid header value.`));
  await assertExplained(/连不上提示词优化服务/, ["invalid header value"]);
});

test("a long answer is cut in the log, and the key is removed before cutting", async () => {
  answers = { responses: answer(503, `${"x".repeat(480)}${apiKey}${"y".repeat(5000)}`) };
  await assertExplained(/暂时不可用/, ["Responses 503"]);
  assert.ok(logged[0].length < 600 && !logged[0].includes(apiKey.slice(0, 8)), logged[0].slice(470));
});

test("nothing configured", async () => {
  const { imageApiBaseUrl, imageApiKey } = appConfig;
  Object.assign(appConfig, { imageApiBaseUrl: "", imageApiKey: "" });
  try {
    await assertExplained(/还没有可用的提示词优化渠道，请联系管理员配置/, ["未配置渠道"]);
  } finally {
    Object.assign(appConfig, { imageApiBaseUrl, imageApiKey });
  }
});

test("with an OpenAI account: a refused login is recorded for the administrator only", async () => {
  db.setAppSetting("image_provider", "openai_oauth");
  const addAccount = (expiresAt: string) => db.upsertOpenAIOAuthAccount({
    email: "owner@example.test", accountId: "acct", userId: "u", organizationId: null, planType: null, clientId: "client",
    accessTokenCiphertext: encryptToken(apiKey), refreshTokenCiphertext: encryptToken(refreshToken), expiresAt,
  });
  const account = addAccount(new Date(Date.now() + 86_400_000).toISOString());
  const state = () => db.listOpenAIOAuthAccounts().find(({ id }) => id === account.id);
  const reply = (status: number, body: string): void => {
    globalThis.fetch = () => Promise.resolve(new Response(body, { status }));
  };
  reply(500, upstreamBody);
  await assertExplained(/暂时不可用/, ["OpenAI OAuth 500", leak]);
  assert.equal(state()?.status, "active", "只有 401 才停用账号");
  logged = [];
  reply(200, `data: ${JSON.stringify({ type: "response.failed", response: { error: { message: leak } } })}\n\n`);
  await assertExplained(/没有返回可用的内容/, [leak]);
  logged = [];
  reply(401, upstreamBody);
  await assertExplained(/拒绝了请求，请联系管理员/, ["OpenAI OAuth 401", leak]);
  const { last_error: lastError, status } = state() ?? {};
  assert.ok(status === "error" && lastError?.includes("OpenAI OAuth 401") && lastError.includes(leak) && !lastError.includes(apiKey), lastError ?? "");
  // 登录过期、换新的也失败
  logged = [];
  addAccount(new Date(Date.now() - 1000).toISOString());
  reply(400, upstreamBody.replace(apiKey, refreshToken));
  await assertExplained(/OpenAI 账号暂时不能用，请联系管理员重新授权/, ["刷新失败", leak]);
  assert.ok(!logged[0].includes(refreshToken) && !state()?.last_error?.includes(refreshToken), "换新用的那个也不能记下来");
  logged = [];
  await assertExplained(/还没有可用的提示词优化渠道/, ["没有可用 OpenAI 账号"]);
});
