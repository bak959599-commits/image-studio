// 卡密兑换测试共用的环境：每个测试一个临时数据库，直接调用真实的接口处理函数。引入本文件就会注册 beforeEach 和 afterEach。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import * as actionsRoute from "../../app/api/admin/redeem/codes/actions/route";
import * as exportRoute from "../../app/api/admin/redeem/codes/export/route";
import * as manualRoute from "../../app/api/admin/redeem/codes/manual/route";
import * as codesRoute from "../../app/api/admin/redeem/codes/route";
import * as searchRoute from "../../app/api/admin/redeem/codes/search/route";
import * as settingsRoute from "../../app/api/admin/redeem/settings/route";
import * as redeemRoute from "../../app/api/redeem/route";
import { createUserSession, hashPassword, sessionCookieName } from "../../lib/auth";
import { appConfig } from "../../lib/config";
import * as db from "../../lib/db";
import type { AdminRedeemCode, AdminRedeemSettings, RedeemHistory } from "../../lib/redeem-types";

export const password = "test-only-password";
export const passwordHash = hashPassword(password);
const defaults = { ...appConfig };
export let workspace = "";
export let admin = "";
export let alice = "";
export let bob = "";
let nextAddress = 0;
/** 按来源限频，测试之间互不影响 */
export const freshAddress = () => `198.18.${(nextAddress += 1) >> 8}.${nextAddress & 255}`;

export const addUser = (name: string, role: "admin" | "member" = "member") =>
  db.createUser({ email: `${name}@example.test`, name, passwordHash, role, groupId: null, monthlyQuota: 0 }).id;

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "image-studio-redeem-test-"));
  Object.assign(appConfig, defaults, { databasePath: path.join(workspace, "app.db"), appBaseUrl: "", trustedProxyIpHeader: "CF-Connecting-IP", imageApiBaseUrl: "", imageApiKey: "" });
  [admin, alice, bob] = [addUser("admin", "admin"), addUser("alice"), addUser("bob")];
});

afterEach(() => {
  db.closeDb();
  Object.assign(appConfig, defaults);
  rmSync(workspace, { force: true, recursive: true });
});

type Handler = (request: NextRequest, context: { params: Promise<never> }) => Promise<Response>;
export interface Options { method?: string; body?: unknown; raw?: string; url?: string; ip?: string; id?: string; session?: string; headers?: Record<string, string> }

/** 默认每次请求都用新的登录和新的来源地址 */
export async function send(handler: unknown, userId: string | null, { body, headers = {}, id = "", ip = freshAddress(), method = "GET", raw, session, url = "/" }: Options = {}) {
  const token = session ?? (userId ? createUserSession(userId).token : null);
  const request = new NextRequest(`https://site.example${url}`, {
    method,
    headers: { "cf-connecting-ip": ip, "content-type": "application/json", ...(token ? { cookie: `${sessionCookieName()}=${token}` } : {}), ...headers },
    ...(raw !== undefined ? { body: raw } : body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const response = await (handler as Handler)(request, { params: Promise.resolve({ id } as never) });
  // 不用 text()：它会去掉开头的 BOM
  const text = Buffer.from(await response.arrayBuffer()).toString("utf8");
  return { status: response.status, headers: response.headers, text, body: text.startsWith("{") ? JSON.parse(text) : null };
}

export const saveSettings = (body: object, session?: string) => send(settingsRoute.PUT, admin, { method: "PUT", body, session });
export const readSettings = async (): Promise<AdminRedeemSettings> => (await send(settingsRoute.GET, admin)).body.settings;
export const open = async (extra: object = {}) => {
  const { body, status } = await saveSettings({ enabled: true, ...extra });
  assert.equal(status, 200, body.error);
};
export const generate = async (extra: object = {}): Promise<{ codes: string[]; batchId: string }> => {
  const { body, status } = await send(codesRoute.POST, admin, { method: "POST", body: { credits: 1000, quantity: 1, ...extra } });
  assert.equal(status, 201, body.error);
  return { codes: codesOf(body.batch.id), batchId: body.batch.id };
};
/** 直接读库，不经过导出，因此不会标记成已经交出去 */
export const codesOf = (batchId: string): string[] => rows("SELECT display FROM redeem_codes WHERE batch_id = ? ORDER BY rowid", batchId).map(({ display }) => String(display));
export const add = (body: object) => send(manualRoute.POST, admin, { method: "POST", body });
export const redeem = (userId: string, code: unknown, options: Options = {}) => send(redeemRoute.POST, userId, { method: "POST", body: { code }, ...options });
export const balance = (userId = alice) => db.getUserFunds(userId).balance;
/** 带 q 的用 POST 搜索，其余用 GET */
export const list = async (query = ""): Promise<{ codes: AdminRedeemCode[]; total: number; totals: Record<string, number>; history: RedeemHistory[] }> =>
  (query.includes("q=")
    ? await send(searchRoute.POST, admin, { method: "POST", body: Object.fromEntries(new URLSearchParams(query)) })
    : await send(codesRoute.GET, admin, { url: `/?${query}` })
  ).body;
export const find = async (code: string): Promise<AdminRedeemCode> => (await list(`q=${code}`)).codes[0];
export const act = (body: object, userId = admin) => send(actionsRoute.POST, userId, { method: "POST", body });
export const exportFile = (body: object, userId = admin) => send(exportRoute.POST, userId, { method: "POST", body });
export const run = (sql: string, ...params: Array<string | number>) => db.getDb().prepare(sql).run(...params);
export const rows = (sql: string, ...params: Array<string | number>) => db.getDb().prepare(sql).all(...params).map((row) => ({ ...row }));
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
/** 账目要对得上：余额等于流水之和；每条兑换记录正好对应一条流水；已用次数等于兑换记录的条数 */
export function assertBooks(): void {
  assert.deepEqual(rows("SELECT u.id FROM users u WHERE credit_balance <> (SELECT COALESCE(SUM(balance_delta), 0) FROM credit_ledger l WHERE l.user_id = u.id)"), []);
  assert.deepEqual(rows("SELECT id FROM redeem_codes c WHERE used_count <> (SELECT COUNT(*) FROM redeem_redemptions r WHERE r.code_id = c.id)"), []);
  assert.deepEqual(
    rows("SELECT id FROM redeem_redemptions r WHERE (SELECT COUNT(*) FROM credit_ledger l WHERE l.redeem_code_id = r.code_id AND l.user_id = r.user_id AND l.balance_delta = r.credits AND l.type = 'topup') <> 1"), [],
  );
  assert.equal(rows("SELECT COUNT(*) AS n FROM credit_ledger WHERE redeem_code_id IS NOT NULL")[0].n, rows("SELECT COUNT(*) AS n FROM redeem_redemptions")[0].n);
}
