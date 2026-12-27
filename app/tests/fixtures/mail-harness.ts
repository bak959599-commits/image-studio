// 发信和注册验证码测试共用的环境：每个测试一个临时数据库和一个假的 SMTP 服务器，直接调用真实的接口处理函数。
// 引入本文件就会注册 beforeEach 和 afterEach；结束时检查所有答复和日志里都没有 SMTP 密码、登录密码和发出去的验证码。
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import * as settingsRoute from "../../app/api/admin/mail/settings/route";
import * as testRoute from "../../app/api/admin/mail/test/route";
import * as codeRoute from "../../app/api/auth/register/code/route";
import * as registerRoute from "../../app/api/auth/register/route";
import * as siteRoute from "../../app/api/site-settings/route";
import { createUserSession, hashPassword, sessionCookieName } from "../../lib/auth";
import { appConfig } from "../../lib/config";
import * as db from "../../lib/db";
import type { AdminMailSettings, MailTestResult } from "../../lib/mail-types";
import { mailTimeouts } from "../../lib/mailer";
import { createMockSmtp, defaultPass, defaultUser } from "../../scripts/mock-smtp-server.mjs";

export const password = "test-only-password";
const passwordHash = hashPassword(password);
const defaults = { ...appConfig };
const timeouts = { ...mailTimeouts };
type Mock = ReturnType<typeof createMockSmtp>;
let mocks: Mock[] = [];
let workspace = "";
export let mock: Mock;
export let port = 0;
export let admin = "";
let nextAddress = 0;
/** 按来源限频，测试之间互不影响 */
export const freshAddress = () => `198.19.${(nextAddress += 1) >> 8}.${nextAddress & 255}`;

/** 所有答复正文和控制台输出 */
export let outputs: string[] = [];
const consoleMethods = ["log", "info", "warn", "error", "debug"] as const;
const originalConsole = Object.fromEntries(consoleMethods.map((name) => [name, console[name]]));

/** 启动一个假的 SMTP 服务器，返回它的端口 */
export async function startMock(options: Parameters<typeof createMockSmtp>[0] = {}): Promise<{ mock: Mock; port: number }> {
  const started = createMockSmtp(options);
  mocks.push(started);
  await new Promise<void>((resolve) => started.server.listen(0, "127.0.0.1", resolve));
  return { mock: started, port: (started.server.address() as AddressInfo).port };
}

export const addUser = (name: string, role: "admin" | "member" = "member") =>
  db.createUser({ email: `${name}@example.test`, name, passwordHash, role, groupId: null, monthlyQuota: 0 }).id;

/** 换成一个还没有任何账号的数据库 */
export function emptyDatabase(): void {
  db.closeDb();
  appConfig.databasePath = path.join(workspace, "empty.db");
}

beforeEach(async () => {
  workspace = mkdtempSync(path.join(tmpdir(), "image-studio-mail-test-"));
  Object.assign(appConfig, defaults, { databasePath: path.join(workspace, "app.db"), appBaseUrl: "", trustedProxyIpHeader: "CF-Connecting-IP", imageApiBaseUrl: "", imageApiKey: "", registerRateLimitPerHour: 100 });
  ({ mock, port } = await startMock());
  admin = addUser("admin", "admin");
  outputs = [];
  for (const name of consoleMethods) {
    console[name] = (...parts: unknown[]) => void outputs.push(parts.map(String).join(" "));
  }
});

afterEach(() => {
  Object.assign(console, originalConsole);
  Object.assign(mailTimeouts, timeouts);
  const status = [db.getAppSetting("mail_status"), db.getAppSetting("mail_settings"), db.getAppSetting("mail_tested")].join("\n");
  const codes = mocks.flatMap(({ messages }) => messages.map(({ code }) => code)).filter((code) => code !== null);
  db.closeDb();
  for (const { http, server } of mocks) {
    server.close();
    http.close();
  }
  mocks = [];
  Object.assign(appConfig, defaults);
  rmSync(workspace, { force: true, recursive: true });
  const everything = `${outputs.join("\n")}\n${status}`;
  for (const secret of [defaultPass, Buffer.from(defaultPass).toString("base64"), Buffer.from(`\0${defaultUser}\0${defaultPass}`).toString("base64"), password]) {
    assert.ok(!everything.includes(secret), "密码出现在接口答复、日志或保存的状态里");
  }
  for (const code of codes) {
    assert.ok(!new RegExp(`(?<![0-9a-f])${code}(?![0-9a-f])`).test(everything), "验证码出现在接口答复、日志或保存的状态里");
  }
});

type Handler = (request: NextRequest, context: { params: Promise<never> }) => Promise<Response> | Response;
export interface Options { method?: string; body?: unknown; ip?: string; session?: string; headers?: Record<string, string> }

/** 默认每次请求都用新的登录和新的来源地址 */
export async function send(handler: unknown, userId: string | null, { body, headers = {}, ip = freshAddress(), method = "POST", session }: Options = {}) {
  const token = session ?? (userId ? createUserSession(userId).token : null);
  const request = new NextRequest("https://site.example/", {
    method,
    headers: { "cf-connecting-ip": ip, "content-type": "application/json", ...(token ? { cookie: `${sessionCookieName()}=${token}` } : {}), ...headers },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const response = await (handler as Handler)(request, { params: Promise.resolve({} as never) });
  const text = await response.text();
  outputs.push(text);
  return { status: response.status, body: JSON.parse(text), cookie: response.headers.get("set-cookie") };
}

/** 默认带上正确的登录密码；测试确认流程时传 currentPassword: undefined */
export const save = (body: object, userId = admin, session?: string) => send(settingsRoute.PUT, userId, { method: "PUT", body: { currentPassword: password, ...body }, session });
export const read = async (): Promise<AdminMailSettings> => (await send(settingsRoute.GET, admin, { method: "GET" })).body.settings;
export const sendTest = async (to = "admin@example.test", userId = admin): Promise<{ status: number; body: { result: MailTestResult; settings: AdminMailSettings; error?: string; code?: string } }> =>
  send(testRoute.POST, userId, { body: { to } });
export const siteSettings = async () => (await send(siteRoute.GET, null, { method: "GET" })).body.settings;

/** 指向假服务器的完整设置 */
export const account = (extra: object = {}) => ({ host: "127.0.0.1", port, encryption: "none", username: defaultUser, password: defaultPass, fromEmail: "sender@mock.test", ...extra });

/** 填好设置、测试成功、打开“注册需要邮箱验证码” */
export async function requireCode(extra: object = {}): Promise<void> {
  for (const step of [() => save(account()), () => sendTest(), () => save({ codeRequired: true, ...extra })]) {
    const { body, status } = await step();
    assert.equal(status, 200, body.error);
  }
  assert.equal((await read()).codeRequired, true);
  mock.messages.length = 0;
}

export const requestCode = (email: string, options: Options = {}) => send(codeRoute.POST, null, { body: { email }, ...options });
export const register = (email: string, emailCode?: unknown, extra: object = {}, options: Options = {}) =>
  send(registerRoute.POST, null, { body: { email, name: "新用户", password: "new-user-password", ...(emailCode === undefined ? {} : { emailCode }), ...extra }, ...options });
/** 请求验证码，并从假服务器读出来 */
export async function receiveCode(email: string): Promise<string> {
  const { body, status } = await requestCode(email);
  assert.equal(status, 200, body.error);
  const mail = mock.messages.filter(({ envelope }) => envelope.to.includes(email.toLowerCase())).at(-1);
  assert.ok(mail?.code, "没有收到带验证码的邮件");
  return mail.code;
}
/** 与正确的不同、格式正确的验证码 */
export const wrongCode = (code: string, step = 1) => String((Number(code) + step) % 1_000_000).padStart(6, "0");

export const rows = (sql: string, ...params: Array<string | number>) => db.getDb().prepare(sql).all(...params).map((row) => ({ ...row }));
export const run = (sql: string) => db.getDb().exec(sql);

/** 把时钟往后拨再执行 */
export async function later<T>(milliseconds: number, action: () => Promise<T>): Promise<T> {
  const { now } = Date;
  const RealDate = Date;
  Date.now = () => now() + milliseconds;
  // nowIso 用 new Date()，要一起往后拨
  globalThis.Date = class extends RealDate {
    constructor(...args: [] | [number | string | Date]) {
      super(...((args.length === 0 ? [RealDate.now()] : args) as [number]));
    }
  } as DateConstructor;
  try {
    return await action();
  } finally {
    globalThis.Date = RealDate;
    Date.now = now;
  }
}
