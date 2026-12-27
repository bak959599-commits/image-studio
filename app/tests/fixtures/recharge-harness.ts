// 自助充值测试共用的环境：每个测试一个临时数据库，真实的接口处理函数，加上独立实现签名的模拟网关。
// 引入本文件就会注册 beforeEach 和 afterEach。
import { mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import type { IncomingMessage, Server, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import * as adminCheckRoute from "../../app/api/admin/recharge/orders/[orderNo]/check/route";
import * as adminEventsRoute from "../../app/api/admin/recharge/events/route";
import * as adminConfirmRoute from "../../app/api/admin/recharge/orders/[orderNo]/confirm/route";
import * as adminSettingsRoute from "../../app/api/admin/recharge/settings/route";
import * as notifyRoute from "../../app/api/pay/notify/route";
import * as returnRoute from "../../app/api/pay/return/route";
import * as checkRoute from "../../app/api/recharge/orders/[orderNo]/check/route";
import * as orderRoute from "../../app/api/recharge/orders/[orderNo]/route";
import * as ordersRoute from "../../app/api/recharge/orders/route";
import * as adminOrdersRoute from "../../app/api/admin/recharge/orders/route";
import * as adminReviewRoute from "../../app/api/admin/recharge/orders/[orderNo]/review/route";
import * as adminVoidRoute from "../../app/api/admin/recharge/orders/[orderNo]/void/route";
import { createUserSession, hashPassword, sessionCookieName } from "../../lib/auth";
import { appConfig } from "../../lib/config";
import * as db from "../../lib/db";
import type { AdminRechargeOrder, RechargeEvent, RechargeOrder } from "../../lib/recharge-types";
import { createMockEpay, defaultKey, defaultPid } from "../../scripts/mock-epay-gateway.mjs";
import type { MockEpayOrder } from "../../scripts/mock-epay-gateway.mjs";

export const password = "test-only-password";
export const passwordHash = hashPassword(password);
export const otherKey = "another-merchant-key-fedcba9876";
export const dayMs = 86_400_000;
const defaults = { ...appConfig };
export let workspace = "";
const servers: Server[] = [];
export let mock: ReturnType<typeof createMockEpay>;
export let gatewayUrl = "";
export let siteUrl = "";
export let admin = "";
export let alice = "";
export let bob = "";

/** 所有响应正文和控制台输出：最后检查里面没有密钥 */
export let outputs: string[] = [];
const consoleMethods = ["log", "info", "warn", "error", "debug"] as const;
const originalConsole = Object.fromEntries(consoleMethods.map((name) => [name, console[name]]));

export function listen(server: Server): Promise<string> {
  servers.push(server);
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)));
}

/** 把本地 HTTP 请求转给公开的两个接口，让模拟网关像真实平台一样访问它们 */
async function site(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = `https://attacker.example${request.url}`; // Host 不可信，任何地址都不应由它生成
  const body = request.method === "POST" ? await new Response(request as unknown as ReadableStream).text() : undefined;
  const webRequest = new NextRequest(url, { method: request.method, body });
  const handler = request.url?.startsWith("/api/pay/notify") ? (request.method === "POST" ? notifyRoute.POST : notifyRoute.GET) : returnRoute.GET;
  const result = await handler(webRequest);
  response.writeHead(result.status, Object.fromEntries(result.headers));
  response.end(await result.text());
}

beforeEach(async () => {
  workspace = mkdtempSync(path.join(tmpdir(), "image-studio-recharge-test-"));
  mock = createMockEpay();
  gatewayUrl = await listen(mock.server);
  siteUrl = await listen(createServer((request, response) => void site(request, response)));
  Object.assign(appConfig, defaults, { databasePath: path.join(workspace, "app.db"), imageApiBaseUrl: "", imageApiKey: "", appBaseUrl: siteUrl });
  const create = (name: string, role: "admin" | "member") =>
    db.createUser({ email: `${name}@example.test`, name, passwordHash, role, groupId: null, monthlyQuota: 0 }).id;
  [admin, alice, bob] = [create("admin", "admin"), create("alice", "member"), create("bob", "member")];
  outputs = [];
  for (const name of consoleMethods) {
    console[name] = (...parts: unknown[]) => void outputs.push(parts.map(String).join(" "));
  }
});

afterEach(() => {
  Object.assign(console, originalConsole);
  db.closeDb();
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    server.close();
  }
  Object.assign(appConfig, defaults);
  rmSync(workspace, { force: true, recursive: true });
  for (const secret of [defaultKey, otherKey, password]) {
    assert.ok(!outputs.join("\n").includes(secret), "密钥或密码出现在接口响应或日志里");
  }
});

type Handler = (request: NextRequest, context: { params: Promise<never> }) => Promise<Response> | Response;

/** 默认每次请求都用新的登录；测试同一个登录的行为时传 session（会话令牌） */
export async function send(
  handler: unknown,
  userId: string | null,
  options: { method?: string; url?: string; body?: unknown; raw?: string; params?: object; session?: string; headers?: Record<string, string> } = {},
) {
  const { body, headers, method = "GET", params = {}, raw, session, url = "/" } = options;
  const token = session ?? (userId ? createUserSession(userId).token : null);
  const request = new NextRequest(`https://attacker.example${url}`, {
    method,
    headers: { ...(token ? { cookie: `${sessionCookieName()}=${token}` } : {}), "content-type": "application/json", ...headers },
    ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const response = await (handler as Handler)(request, { params: Promise.resolve(params as never) });
  const text = await response.text();
  outputs.push(text);
  return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : text, headers: response.headers };
}

/** 默认带上正确的登录密码；测试确认流程时传 currentPassword: undefined */
export const saveSettings = (body: object, userId = admin, session?: string) =>
  send(adminSettingsRoute.PUT, userId, { method: "PUT", body: { currentPassword: password, ...body }, session });
export const configure = async (extra: object = {}) => {
  const result = await saveSettings({ enabled: true, gatewayUrl, merchantId: defaultPid, merchantKey: defaultKey, ...extra });
  assert.equal(result.status, 200, result.body.error);
  return result.body.settings;
};
export const create = (userId: string, amount: unknown = "10.00", payType = "alipay") =>
  send(ordersRoute.POST, userId, { method: "POST", body: { amount, payType } });
export const readOrder = (userId: string, orderNo: string) => send(orderRoute.GET, userId, { params: { orderNo } });
export const check = (userId: string, orderNo: string) => send(checkRoute.POST, userId, { method: "POST", params: { orderNo } });
export const adminCheck = (userId: string, orderNo: string) => send(adminCheckRoute.POST, userId, { method: "POST", params: { orderNo } });
export const balance = (userId = alice) => db.getUserFunds(userId).balance;
export const topups = (userId = alice) => db.listCreditEntries({ userId, type: "topup", page: 1, pageSize: 50 }).entries;
/** 线下核实入账。默认填写正确的商户订单号 */
export const confirm = (userId: string, orderNo: string, body: object, session?: string) =>
  send(adminConfirmRoute.POST, userId, { method: "POST", params: { orderNo }, body: { merchantOrderNo: orderNo, ...body }, session });
/** 平台无法确认时，由管理员担保入账 */
export const vouch = (userId: string, orderNo: string, body: object) => confirm(userId, orderNo, { verifiedOnPlatform: true, currentPassword: password, ...body });
export const voidOrder = (userId: string, orderNo: string, reason: unknown = "已在平台退款") =>
  send(adminVoidRoute.POST, userId, { method: "POST", params: { orderNo }, body: { reason } });
/** 记下对一笔已到账订单的核实结论 */
export const review = (userId: string, orderNo: string, body: object) => send(adminReviewRoute.POST, userId, { method: "POST", params: { orderNo }, body });
/** 管理端看到的一笔订单，也可以用交易号查 */
export const adminOrder = async (query: string): Promise<AdminRechargeOrder> => (await send(adminOrdersRoute.GET, admin, { url: `/?q=${query}` })).body.orders[0];
/** 用浏览器打开平台签发的跳回地址 */
export const goBack = (url: string) => send(returnRoute.GET, null, { url: `/api/pay/return${new URL(url).search}` });
/** 把同样的参数发给通知接口 */
export const replay = (url: string) => send(notifyRoute.GET, null, { url: `/api/pay/notify${new URL(url).search}` });
/** 网关收到的查单请求 */
export const queries = () => mock.requests.filter(({ path: route }) => route === "/api.php");
/** 换成一个旧版平台：每打开一次付款链接就新建一条记录 */
export async function legacyPlatform() {
  const legacy = createMockEpay({ legacy: true });
  await configure({ gatewayUrl: await listen(legacy.server) });
  return legacy;
}
/** 用户为同一笔订单又付了一次：平台上多出一条已付款的记录，并发来通知 */
export function payAgain(remote: MockEpayOrder, tradeNo = "SECOND") {
  const second = { ...remote, status: 1, tradeNo };
  if (!mock.rows.some((row) => row.tradeNo === tradeNo)) mock.rows.push(second);
  return mock.notify(second);
}
/** 把时钟往后拨再执行：用于跳过进程内存里按时间计的限制 */
export async function later<T>(milliseconds: number, action: () => Promise<T>): Promise<T> {
  const { now } = Date;
  Date.now = () => now() + milliseconds;
  try {
    return await action();
  } finally {
    Date.now = now;
  }
}
/** 让网关给不出可以识别的答复 */
export const breakQueries = (gateway = mock) => gateway.setControl({ query: { code: -9, msg: "系统维护" } });
export const events = async (query = "") =>
  (await send(adminEventsRoute.GET, admin, { url: `/?${query}` })).body.events as RechargeEvent[];
export const run = (sql: string, ...params: string[]) => db.getDb().prepare(sql).run(...params);
/** 把订单的创建时间改到若干天之前 */
export const age = (orderNo: string, days: number) => {
  const at = new Date(Date.now() - days * dayMs).toISOString();
  run("UPDATE recharge_orders SET created_at = ?, expires_at = ? WHERE order_no = ?", at, at, orderNo);
};

/** 换成另一个商户，返回它的模拟网关 */
export async function switchMerchant(pid = "2002") {
  const next = createMockEpay({ pid, key: otherKey });
  const url = await listen(next.server);
  const { body, status } = await saveSettings({ gatewayUrl: url, merchantId: pid, merchantKey: otherKey });
  assert.equal(status, 200, body.error);
  return { next, url, settings: body.settings };
}

/** 下单并在模拟网关打开收银台；网关会独立验证签名和参数 */
export async function openOrder(userId = alice, amount = "10.00"): Promise<{ order: RechargeOrder; remote: MockEpayOrder }> {
  const { body, status } = await create(userId, amount);
  assert.equal(status, 201, body.error);
  const page = await (await fetch(body.order.payUrl)).text();
  const remote = mock.orders.get(body.order.orderNo);
  assert.ok(remote, page);
  return { order: body.order, remote };
}
