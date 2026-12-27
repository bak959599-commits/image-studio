// 开放接口：脚本或发卡平台用接口密钥生成、查询、作废卡密，以及密钥的管理。
import { test } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import * as callsRoute from "../app/api/admin/redeem/calls/route";
import * as keyRoute from "../app/api/admin/redeem/keys/[id]/route";
import * as keysRoute from "../app/api/admin/redeem/keys/route";
import * as logsRoute from "../app/api/admin/redeem/logs/route";
import * as batchesRoute from "../app/api/admin/redeem/batches/route";
import * as userRoute from "../app/api/admin/users/[id]/route";
import * as issueRoute from "../app/api/open/redeem-codes/route";
import * as queryRoute from "../app/api/open/redeem-codes/query/route";
import * as voidRoute from "../app/api/open/redeem-codes/void/route";
import { createUserSession } from "../lib/auth";
import { appConfig } from "../lib/config";
import * as db from "../lib/db";
import { runMaintenance } from "../lib/maintenance";
import { apiLimits, isIpAllowed, maxConflicts, maxReplays } from "../lib/redeem-api";
import { changeCodes, listCodeIds } from "../lib/redeem-store";
import type { RedeemBatch, RedeemCall, RedeemKey, RedeemLog } from "../lib/redeem-types";
import { runRace } from "./fixtures/race";
import {
  act, addUser, admin, alice, assertBooks, balance, bob, exportFile, find, freshAddress, generate, later, list, open, password, readSettings, redeem, rows, run, saveSettings, send,
} from "./fixtures/redeem-harness";
import type { Options } from "./fixtures/redeem-harness";

const keyBody = { name: "发卡平台", dailyCredits: 10_000, maxCreditsPerCall: 5_000 };
const create = (extra: object = {}, session?: string) => send(keysRoute.POST, admin, { method: "POST", body: { ...keyBody, currentPassword: password, ...extra }, session });
const makeKey = async (extra: object = {}): Promise<{ id: string; secret: string }> => {
  const { body, status } = await create(extra);
  assert.equal(status, 201, body?.error);
  return { id: body.key.id, secret: body.secret };
};
const change = (id: string, body: object) => send(keyRoute.PATCH, admin, { method: "PATCH", id, body });
const keys = async (): Promise<RedeemKey[]> => (await send(keysRoute.GET, admin)).body.keys;
const calls = async (query = ""): Promise<{ calls: RedeemCall[]; total: number }> => (await send(callsRoute.GET, admin, { url: `/?${query}` })).body;
const batches = async (query = ""): Promise<RedeemBatch[]> => (await send(batchesRoute.GET, admin, { url: `/?${query}` })).body.batches;
const logs = async (query = ""): Promise<RedeemLog[]> => (await send(logsRoute.GET, admin, { url: `/?${query}` })).body.logs;
/** 用密钥调用，不带登录 */
const call = (route: { POST: unknown }, secret: string | null, body: unknown, options: Options = {}) =>
  send(route.POST, null, { method: "POST", body, ...options, headers: { ...(secret ? { authorization: `Bearer ${secret}` } : {}), ...options.headers } });
const issue = (secret: string | null, body: object = {}, options: Options = {}) => call(issueRoute, secret, { credits: 100, ...body }, options);

// ---- 密钥 ----

test("creating a key needs the password, shows it once, and stores only a digest", async () => {
  for (const [currentPassword, code] of [[undefined, "password_required"], ["wrong", "password_incorrect"]] as const) assert.deepEqual([(await create({ currentPassword })).status, (await create({ currentPassword })).body.code], [403, code]);
  assert.deepEqual(await keys(), []);
  const { body, headers, status } = await create({ allowedIps: ["203.0.113.0/24"] });
  assert.deepEqual([status, headers.get("cache-control"), /^isk_[a-z0-9]{10}_[A-Za-z0-9_-]{43}$/.test(body.secret), body.secret.startsWith(`isk_${body.key.id}_`)], [201, "no-store", true, true]);
  const { body: listed, text } = await send(keysRoute.GET, admin);
  const secretPart = body.secret.slice(-43);
  assert.ok(!text.includes(secretPart) && !JSON.stringify(rows("SELECT * FROM redeem_keys")).includes(secretPart) && !JSON.stringify(await logs()).includes(secretPart), "之后哪里都查不到");
  const [key] = listed.keys as RedeemKey[];
  assert.deepEqual([key.name, key.enabled, key.creatorActive, key.allowedIps, key.dailyCredits, key.maxCreditsPerCall, key.createdByEmail, key.lastUsedAt], ["发卡平台", true, true, ["203.0.113.0/24"], 10_000, 5_000, "admin@example.test", null]);
  const [log] = await logs("action=key_created");
  assert.ok(log.actorEmail === "admin@example.test" && /发卡平台（isk_.{10}_…），每日上限 10000，单次上限 5000，来源 203\.0\.113\.0\/24/.test(log.detail), log.detail);
  // 输错太多次，这个登录失效，与其他需要密码的操作共用同一个次数
  const session = createUserSession(admin).token;
  for (let index = 0; index < 9; index += 1) await create({ currentPassword: "wrong" }, session);
  assert.equal((await create({ currentPassword: "wrong" }, session)).body.code, "password_locked");
  for (const bad of [{ name: "" }, { name: "x".repeat(41) }, { dailyCredits: 0 }, { maxCreditsPerCall: 20_000 }, { dailyCredits: 1.5 }, { allowedIps: ["shop.example.com"] }, { allowedIps: ["203.0.113.7/33"] }, { allowedIps: ["::1/129"] }, { extra: 1 }]) assert.equal((await create(bad)).status, 400, JSON.stringify(bad));
});

test("a key that is wrong, missing, disabled or deleted gets nothing, from the very next call", async () => {
  await open();
  const { id, secret } = await makeKey();
  assert.equal((await issue(secret)).status, 201);
  const wrong = [null, "", "isk_x", `${secret}x`, `${secret.slice(0, -1)}${secret.endsWith("A") ? "B" : "A"}`, secret.replace(id, "aaaaaaaaaa"), secret.toUpperCase()];
  const answers = [];
  for (const text of wrong) answers.push(await issue(text));
  assert.deepEqual([new Set(answers.map(({ text }) => text)).size, answers[0].status, answers[0].body.code], [1, 401, "invalid_api_key"], "说法完全相同");
  assert.equal((await change(id, { enabled: false })).status, 200, "停用不需要密码");
  for (const route of [issueRoute, queryRoute, voidRoute]) assert.deepEqual([(await call(route, secret, { credits: 1, code: "x" })).status, (await call(route, secret, {})).body.code], [403, "api_key_disabled"]);
  assert.equal((await change(id, { enabled: true })).body.code, "password_required", "重新启用需要");
  assert.equal((await change(id, { enabled: true, currentPassword: password })).status, 200);
  assert.equal((await issue(secret)).status, 201);
  assert.equal((await send(keyRoute.DELETE, admin, { method: "DELETE", id })).status, 200);
  assert.equal((await issue(secret)).body.code, "invalid_api_key");
  assert.deepEqual([await keys(), (await change(id, { name: "x" })).body.code, (await send(keyRoute.DELETE, admin, { method: "DELETE", id })).body.code], [[], "key_not_found", "key_not_found"]);
  assert.equal((await list("source=api")).total, 2, "已经发出去的卡密不受影响");
  assert.deepEqual((await calls()).calls.filter(({ keyId }) => keyId === id).every(({ keyName }) => keyName === "发卡平台"), true, "记录里还看得到名字");
});

test("a login cannot be used to call the open API, whoever it belongs to", async () => {
  await open();
  for (const user of [admin, alice]) {
    for (const [route, body] of [[issueRoute, { credits: 100 }], [queryRoute, { code: "ABCDEFGHJK" }], [voidRoute, { code: "ABCDEFGHJK" }]] as const) {
      const { body: answer, status } = await send(route.POST, user, { method: "POST", body });
      assert.deepEqual([status, answer.code], [401, "invalid_api_key"]);
    }
  }
  assert.equal((await list()).total, 0);
  // 密钥也换不来后台权限
  const { secret } = await makeKey();
  assert.equal((await send(keysRoute.GET, null, { headers: { authorization: `Bearer ${secret}` } })).status, 401);
  // 来自其他网站的来源头不影响脚本调用；X-API-Key 也可以
  assert.equal((await call(issueRoute, null, { credits: 1 }, { headers: { "x-api-key": secret, origin: "https://platform.example", "sec-fetch-site": "cross-site" } })).status, 201);
});

test("a key stops working when the admin who made it is demoted, disabled or deleted", async () => {
  await open();
  const second = addUser("second", "admin");
  const made = await send(keysRoute.POST, second, { method: "POST", body: { ...keyBody, currentPassword: password } });
  const { secret } = made.body;
  assert.equal((await issue(secret)).status, 201);
  for (const stop of [() => db.updateUser(second, { role: "member" }), () => db.updateUser(second, { role: "admin", status: "disabled" }), () => db.deleteUser(second)]) {
    stop();
    assert.deepEqual([(await issue(secret)).body.code, (await keys())[0].creatorActive], ["api_key_disabled", false]);
  }
});

test("a key does not come back to life when its creator becomes an admin again", async () => {
  await open();
  run("UPDATE users SET admin_since = '2026-01-01T00:00:00.000Z' WHERE id = ?", admin);
  const second = addUser("second", "admin");
  const update = (body: object) => send(userRoute.PUT, admin, { method: "PUT", id: second, body: { ...body, currentPassword: password } });
  for (const [stop, restore] of [[{ status: "disabled" }, { status: "active" }], [{ role: "member" }, { role: "admin" }]]) {
    const { body: { key, secret } } = await send(keysRoute.POST, second, { method: "POST", body: { ...keyBody, name: `乙${stop.role ?? ""}`, currentPassword: password } });
    assert.equal((await issue(secret)).status, 201);
    assert.equal((await update(stop)).status, 200);
    assert.deepEqual([(await issue(secret)).body.code, (await change(key.id, { enabled: true, currentPassword: password })).body.code], ["api_key_disabled", "creator_inactive"], "现在启用的话，会在他恢复的那一刻突然生效");
    assert.equal((await update(restore)).status, 200);
    const [now] = (await keys()).filter(({ id }) => id === key.id);
    assert.deepEqual([(await issue(secret)).body.code, now.enabled, now.creatorActive], ["api_key_disabled", false, true]);
    const [log] = await logs("action=key_changed");
    assert.deepEqual([log.keyId, log.actorEmail, log.detail], [key.id, "admin@example.test", `${key.name}，停用：创建它的管理员已被禁用、降级或删除（second@example.test）`]);
    assert.equal((await change(key.id, { enabled: true })).body.code, "password_required");
    assert.equal((await change(key.id, { enabled: true, currentPassword: password })).status, 200);
    assert.equal((await issue(secret)).status, 201);
  }
  // 删除创建人；别人的密钥不受影响
  const mine = await makeKey();
  assert.equal((await send(userRoute.DELETE, admin, { method: "DELETE", id: second, body: { currentPassword: password } })).status, 200);
  assert.deepEqual((await keys()).map(({ enabled, id }) => [id === mine.id, enabled]), [[true, true], [false, false], [false, false]]);
});

test("a new key stays in the security notes for a week, unless it is deleted", async () => {
  const { id } = await makeKey();
  const notes = (await readSettings()).alerts;
  assert.deepEqual(notes.map(({ count, createdBy, keyName, kind }) => [kind, keyName, createdBy, count]), [["key_created", "发卡平台", "admin@example.test", 1]]);
  assert.equal((await later(8 * 86_400_000, () => readSettings())).alerts.length, 0);
  await send(keyRoute.DELETE, admin, { method: "DELETE", id });
  assert.equal((await readSettings()).alerts.length, 0);
});

test("loosening a key needs the password, tightening it does not", async () => {
  const { id } = await makeKey({ allowedIps: ["203.0.113.7", "203.0.113.8"] });
  for (const looser of [{ dailyCredits: 10_001 }, { maxCreditsPerCall: 5_001 }, { allowedIps: [] }, { allowedIps: ["203.0.113.7", "198.51.100.1"] }]) {
    assert.equal((await change(id, looser)).body.code, "password_required", JSON.stringify(looser));
  }
  for (const tighter of [{ name: "新名字" }, { maxCreditsPerCall: 100, dailyCredits: 1_000 }, { allowedIps: ["203.0.113.7"] }, { enabled: false }]) assert.equal((await change(id, tighter)).status, 200, JSON.stringify(tighter));
  assert.equal((await change(id, { dailyCredits: 50 })).body.code, "invalid_limits", "单次上限不能超过每日上限");
  assert.equal((await change(id, { dailyCredits: 9_000, allowedIps: [], enabled: true, currentPassword: password })).status, 200);
  const [latest] = await logs("action=key_changed");
  assert.equal(latest.detail, "新名字，启用，每日上限 1000 → 9000，来源 203.0.113.7 → 不限");
});

test("a key loosened while someone else is switching it off stays off", async () => {
  const { id } = await makeKey();
  const saving = change(id, { dailyCredits: 20_000, currentPassword: password });
  await new Promise((resolve) => setImmediate(resolve));
  run("UPDATE redeem_keys SET enabled = 0");
  assert.equal((await saving).body.code, "key_conflict");
  assert.deepEqual((await keys()).map(({ dailyCredits, enabled }) => [dailyCredits, enabled]), [[10_000, false]]);
});

// ---- 生成 ----

test("a script gets codes that users can redeem", async () => {
  await open();
  const { id, secret } = await makeKey();
  const { body, headers, status } = await issue(secret, { credits: 1_000, quantity: 3, validDays: 30, note: "订单 88", requestId: "order-88" });
  assert.deepEqual([status, headers.get("cache-control"), body.requestId, body.duplicate, body.credits, body.codes.length], [201, "no-store", "order-88", false, 1_000, 3]);
  assert.ok(Math.abs(Date.parse(body.expiresAt) - Date.now() - 30 * 86_400_000) < 5_000);
  assert.ok(body.codes.every((item: { code: string; status: string }) => /^([2-9A-Z]{5}-){4}[2-9A-Z]{5}$/.test(item.code) && item.status === "active"));
  assert.equal((await redeem(alice, body.codes[0].code)).body.credits, 1_000);
  assertBooks();
  const [listed] = (await list("source=api&status=used")).codes;
  assert.deepEqual([listed.createdBy, listed.note, listed.batchId, listed.keyId], ["发卡平台", "订单 88", body.batchId, id]);
  const [key] = await keys();
  assert.deepEqual([key.issuedLast24h, key.issuedTotal, key.callsLast24h, key.lastUsedIp?.startsWith("198.18.")], [{ codes: 3, credits: 3_000 }, { codes: 3, credits: 3_000 }, { total: 1, refused: 0 }, true]);
  assert.deepEqual((await calls(`keyId=${id}`)).calls.map(({ action, batchId, credits, error, quantity, status: result }) => [action, result, error, quantity, credits, batchId]), [["issue", 201, null, 3, 3_000, body.batchId]]);
  assert.deepEqual((await logs("action=issued")).map(({ actorEmail, actorName, credits, detail, quantity }) => [actorName, actorEmail, quantity, credits, detail]), [["发卡平台", null, 3, 3_000, "订单 88"]]);
  // 已经交给发卡平台了，不能再导出去上架一次
  assert.ok(listed.exportedAt !== null);
  assert.deepEqual([(await list("exported=no")).total, (await exportFile({ format: "text" })).body.code], [0, "no_codes"]);
});

test("retrying with the same requestId returns the same codes, however often and whatever changed since", async () => {
  await open();
  const { id, secret } = await makeKey({ dailyCredits: 500, maxCreditsPerCall: 500 });
  const order = { credits: 100, quantity: 5, validDays: 7, requestId: "A.1:2_3-4" };
  const first = await issue(secret, order);
  assert.equal(first.status, 201);
  // 上限已经用完、充值已经关闭、单张上限调低，重试仍然拿到原来那一批
  await saveSettings({ enabled: false, maxCreditsPerCode: 1 });
  const again = await later(23 * 3_600_000, () => issue(secret, order));
  assert.deepEqual([again.status, again.body.duplicate, again.body.codes, again.body.batchId, again.body.expiresAt], [200, true, first.body.codes, first.body.batchId, first.body.expiresAt]);
  assert.equal((await list()).total, 5);
  // 标识只在同一个密钥里有效；兑换和停用之后，返回的状态是最新的
  await open({ maxCreditsPerCode: 1_000 });
  const other = await makeKey({ name: "另一个" });
  assert.notEqual((await issue(other.secret, order)).body.batchId, first.body.batchId);
  for (const different of [{ credits: 99 }, { quantity: 4 }, { validDays: 8 }, { validDays: undefined }, { note: "x" }]) {
    const { body, status } = await issue(other.secret, { ...order, ...different });
    assert.deepEqual([status, body.code, body.batchId], [409, "request_id_conflict", undefined], JSON.stringify(different));
  }
  await redeem(alice, first.body.codes[0].code);
  assert.deepEqual((await issue(secret, order)).body.codes.map(({ status }: { status: string }) => status), ["used", "active", "active", "active", "active"]);
  assert.deepEqual((await calls(`keyId=${id}`)).calls.filter(({ action }) => action === "replay").map(({ batchId, credits, quantity }) => [batchId, quantity, credits]), Array(2).fill([first.body.batchId, 5, 500]), "看得出哪一批被取过");
  assert.throws(() => run("INSERT INTO redeem_batches (id, source, note, credits, max_uses, quantity, total_credits, expires_at, actor_id, actor_name, actor_email, api_key_id, request_id, request_json, created_at) SELECT 'x', source, note, credits, max_uses, quantity, total_credits, expires_at, actor_id, actor_name, actor_email, api_key_id, request_id, request_json, created_at FROM redeem_batches WHERE api_key_id = ?", id), /UNIQUE constraint/);
  for (const bad of ["", " ", "a b", "中", "x".repeat(65)]) assert.equal((await issue(other.secret, { requestId: bad })).status, 400, bad);
});

test("a stolen key cannot be used to read out codes sold earlier", async () => {
  await open();
  const { id, secret } = await makeKey({ dailyCredits: 1_000, maxCreditsPerCall: 1_000 });
  const order = { credits: 100, note: "订单 20261225001", requestId: "order-20261225001" };
  const { batchId, codes: [{ code }] } = (await issue(secret, order)).body;
  // 过了一天，只说是哪一批，不再给卡密，也不会再生成一批
  const old = await later(25 * 3_600_000, () => issue(secret, order));
  assert.deepEqual([old.status, old.body.code, old.body.batchId, old.text.includes(code), (await list()).total], [409, "request_id_expired", batchId, false, 1]);
  // 填一个超过上限的数来打听订单号：存在与不存在的答复完全相同
  for (const probe of [{ credits: 100_001 }, { credits: 5, quantity: 501 }, { credits: 1_001 }, { credits: 950 }]) {
    const [exists, missing] = [await issue(secret, { ...order, ...probe }), await issue(secret, { ...order, ...probe, requestId: "order-20269999999" })];
    assert.deepEqual([exists.status, exists.text], [missing.status, missing.text], JSON.stringify(probe));
  }
  await saveSettings({ enabled: false });
  assert.equal((await issue(secret, { ...order, credits: 5 })).body.code, "redeem_disabled");
  await open();
  // 用便宜的数去试，次数多了就不再返回以前的卡密；新的订单照常。上面 5 次对不上的也算
  for (let index = 5; index < maxConflicts; index += 1) {
    assert.equal((await issue(secret, order)).status, 200, "还没有到次数");
    assert.equal((await issue(secret, { ...order, credits: index + 1 })).body.code, "request_id_conflict");
  }
  const locked = await issue(secret, order);
  assert.deepEqual([locked.status, locked.body.code, locked.body.batchId, locked.text.includes(code)], [409, "request_id_locked", batchId, false]);
  assert.equal((await issue(secret, { credits: 100, requestId: "order-20261225002" })).status, 201);
  const alerts = (await readSettings()).alerts.filter(({ kind }) => kind === "key_replay");
  assert.deepEqual(alerts.map(({ count, keyName }) => [keyName, count]), [["发卡平台", maxConflicts + 2]]);
  assert.equal((await calls(`keyId=${id}&refused=yes&pageSize=100`)).calls.find(({ error }) => error === "request_id_expired")?.batchId, batchId);
});

test("wrong guesses count even when the answer is something else, and used-up credits do not make guessing free", async () => {
  await open();
  const { id, secret } = await makeKey({ dailyCredits: 300, maxCreditsPerCall: 100 });
  const order = (index: number) => ({ credits: 100, requestId: `order-${index}` });
  for (const index of [1, 2, 3]) assert.equal((await issue(secret, order(index))).status, 201);
  const [missing] = [await issue(secret, order(9))];
  for (let index = 0; index < maxConflicts; index += 1) {
    const wrong = await issue(secret, { ...order(1), note: String(index) });
    assert.deepEqual([wrong.status, wrong.text], [403, missing.text], "答复与不存在的标识相同，但内部计为冲突");
  }
  assert.equal((await issue(secret, order(1))).body.code, "request_id_locked");
  const refused = (await calls(`keyId=${id}&refused=yes&pageSize=100`)).calls.map(({ error, status }) => `${status} ${error}`);
  assert.equal(refused.filter((text) => text === "403 request_id_conflict").length, maxConflicts, "后台看得出真正的原因");
  // 兑换关闭时同样计入
  const other = await makeKey({ name: "另一个" });
  await issue(other.secret, order(1));
  await saveSettings({ enabled: false });
  for (let index = 0; index < maxConflicts; index += 1) assert.equal((await issue(other.secret, { ...order(1), note: String(index) })).body.code, "redeem_disabled");
  assert.equal((await issue(other.secret, order(1))).body.code, "request_id_locked");
  // 过了 24 小时重新计算
  run("UPDATE redeem_keys SET conflicts_since = '2026-01-01T00:00:00.000Z'");
  assert.equal((await issue(other.secret, order(1))).status, 200);
  await issue(other.secret, { ...order(1), note: "x" });
  assert.deepEqual(rows("SELECT conflicts FROM redeem_keys WHERE id = ?", other.id), [{ conflicts: 1 }]);
});

test("a key can only read back so many different batches a day", async () => {
  await open();
  const { secret } = await makeKey();
  const order = (index: number) => ({ credits: 1, requestId: `order-${index}` });
  const minute = (index: number) => Math.floor(index / 20) * 61_000; // 避开每分钟的调用次数
  for (let index = 0; index <= maxReplays + 1; index += 1) assert.equal((await later(minute(index), () => issue(secret, order(index)))).status, 201);
  // 每单都马上再调用一次的脚本：不占名额
  for (let index = 0; index <= maxReplays + 1; index += 1) assert.equal((await later(100_000 + minute(index), () => issue(secret, order(index)))).status, 200);
  assert.deepEqual(rows("SELECT COUNT(replayed_at) AS n FROM redeem_batches"), [{ n: 0 }]);
  // 过了 31 分钟再来取的才算
  run("UPDATE redeem_batches SET created_at = ?", new Date(Date.now() - 31 * 60_000).toISOString());
  for (let index = 0; index < maxReplays; index += 1) assert.equal((await later(200_000 + minute(index), () => issue(secret, order(index)))).status, 200);
  const locked = await later(400_000, () => issue(secret, order(maxReplays)));
  assert.deepEqual([locked.status, locked.body.code, "codes" in locked.body], [409, "request_id_locked", false]);
  assert.equal((await later(400_000, () => issue(secret, order(0)))).status, 200, "已经重取过的可以再取");
  assert.equal((await later(400_000, () => issue(secret, { credits: 1, requestId: "new" }))).status, 201, "新的订单不受影响");
  assert.equal((await later(400_000, () => issue(secret, { credits: 1, requestId: "new" }))).status, 200, "名额用完之后，刚生成的仍然可以重试");
  // 一天前重取的不再占名额；这一批是半小时前生成的，仍然能取
  run("UPDATE redeem_batches SET replayed_at = '2026-01-01T00:00:00.000Z' WHERE request_id <> 'order-0' AND replayed_at IS NOT NULL");
  assert.equal((await later(400_000, () => issue(secret, order(maxReplays)))).status, 200);
});

test("conflicts are counted even when other refused calls are no longer written down", async () => {
  await open();
  const { id, secret } = await makeKey();
  const order = { credits: 100, requestId: "order-1" };
  await issue(secret, order);
  for (let index = 0; index < 35; index += 1) await call(queryRoute, secret, { code: "ABCDEFGHJK" });
  for (let index = 0; index < maxConflicts; index += 1) await issue(secret, { ...order, note: String(index) });
  assert.equal((await issue(secret, order)).body.code, "request_id_locked");
  const logged = async (keyId: string) => Number(rows("SELECT COUNT(*) AS n FROM redeem_calls WHERE key_id = ? AND error = 'request_id_conflict'", keyId)[0].n);
  assert.equal(await logged(id), maxConflicts, "别的错误占不掉它们的名额");
  const other = await makeKey({ name: "另一个" });
  await issue(other.secret, order);
  for (let index = 0; index < 45; index += 1) await issue(other.secret, { ...order, note: String(index) });
  assert.deepEqual([await logged(other.id), rows("SELECT conflicts FROM redeem_keys WHERE id = ?", other.id)[0].conflicts], [30, 45], "记录有条数限制，次数照数");
  // 调用记录清理之后也还记得
  run("DELETE FROM redeem_calls");
  assert.equal((await issue(secret, order)).body.code, "request_id_locked");
});

test("everything a leaked key made can be found and stopped in one step, except what was already settled", async () => {
  await open();
  const [leaked, other] = [await makeKey({ name: "同名" }), await makeKey({ name: "同名" })];
  const made: Array<{ batchId: string; codes: Array<{ code: string }> }> = [];
  for (let index = 0; index < 5; index += 1) made.push((await issue(leaked.secret, { credits: 10, quantity: 2, requestId: `o-${index}` })).body);
  const kept = (await issue(other.secret, { credits: 10, requestId: "o-1" })).body;
  assert.deepEqual((await batches(`keyId=${leaked.id}`)).map(({ keyId, requestId }) => [keyId === leaked.id, requestId]), [4, 3, 2, 1, 0].map((index) => [true, `o-${index}`]));
  assert.deepEqual((await batches("requestId=o-1")).map(({ id }) => id).sort(), [made[1].batchId, kept.batchId].sort());
  assert.equal((await list(`keyId=${leaked.id}`)).total, 10);
  const codeOf = (batch: number, index: number): string => made[batch].codes[index].code;
  await redeem(alice, codeOf(0, 0));
  await call(voidRoute, leaked.secret, { code: codeOf(0, 1), reason: "买家退款" });
  await act({ action: "disable", ids: [(await find(codeOf(1, 0))).id], reason: "核实中" });
  assert.deepEqual((await act({ action: "disable", keyId: leaked.id, since: "2999-01-01T00:00:00Z" })).body, { changed: 0, skipped: 0 });
  assert.deepEqual((await act({ action: "disable", keyId: leaked.id, since: "2026-01-01T00:00:00Z", reason: "密钥泄露" })).body, { changed: 7, skipped: 3 });
  const [log] = await logs("action=disabled");
  assert.deepEqual([log.keyId, log.batchId, log.quantity, log.detail], [leaked.id, null, 7, "密钥泄露"]);
  assert.equal((await redeem(bob, codeOf(4, 0))).body.code, "redeem_invalid");
  assert.equal((await redeem(bob, kept.codes[0].code)).status, 200, "别的密钥生成的不受影响");
  // 核对过没有问题的，可以一批一批恢复；查明是别人发的，按批次停用，之后启用整个密钥也不恢复
  assert.deepEqual((await act({ action: "enable", batchId: made[4].batchId })).body, { changed: 2, skipped: 0 });
  assert.deepEqual((await act({ action: "disable", batchId: made[3].batchId, reason: "不是我发的" })).body, { changed: 2, skipped: 0 });
  assert.deepEqual((await act({ action: "disable", ids: [(await find(codeOf(2, 0))).id], reason: "已退款" })).body, { changed: 1, skipped: 0 });
  assert.deepEqual((await act({ action: "disable", keyId: leaked.id })).body, { changed: 2, skipped: 8 }, "再停用整个密钥也不改变它");
  assert.deepEqual((await act({ action: "enable", keyId: leaked.id })).body, { changed: 4, skipped: 6 });
  assert.deepEqual([(await find(codeOf(2, 0))).status, (await find(codeOf(2, 0))).disabledScope, (await find(codeOf(2, 1))).status], ["disabled", "single", "active"]);
  assert.deepEqual([(await find(codeOf(3, 0))).status, (await find(codeOf(3, 0))).disabledScope, (await find(codeOf(3, 0))).disableReason, (await redeem(bob, codeOf(3, 0))).body.code], ["disabled", "batch", "不是我发的", "redeem_invalid"]);
  assert.deepEqual([(await redeem(bob, codeOf(4, 0))).status, (await find(codeOf(0, 1))).status, (await find(codeOf(1, 0))).status], [200, "voided", "disabled"]);
  for (const bad of [{ keyId: leaked.id, batchId: made[0].batchId }, { batchId: made[0].batchId, since: "2026-01-01T00:00:00Z" }, { keyId: leaked.id, since: "昨天" }]) assert.equal((await act({ action: "disable", ...bad })).status, 400, JSON.stringify(bad));
});

test("an operation over several batches does not claim to be about one of them, even when done in steps", async () => {
  await open({ maxQuantity: 1_500 });
  const { id, secret } = await makeKey();
  const sent = [];
  for (let index = 0; index < 2; index += 1) sent.push((await issue(secret, { credits: 1, quantity: 1_100 })).body.batchId);
  assert.deepEqual((await act({ action: "disable", keyId: id })).body, { changed: 2_200, skipped: 0 });
  assert.deepEqual((await act({ action: "enable", batchId: sent[1] })).body, { changed: 1_100, skipped: 0 });
  const entries = (await logs()).filter(({ action }) => action === "disabled" || action === "enabled");
  assert.deepEqual(entries.map(({ action, batchId, quantity }) => [action, quantity, batchId]), [["enabled", 1_100, sent[1]], ["disabled", 2_200, null]]);
});

test("codes made while a large operation is running are never touched by it, even if they take the place of deleted ones", async () => {
  await open({ maxQuantity: 5_000 });
  const outcome = { void: "voided", disable: "disabled", delete: "deleted" };
  for (const action of ["void", "disable", "delete"]) {
    const [leaked, other] = [await makeKey({ name: "甲" }), await makeKey({ name: "乙" })];
    await issue(leaked.secret, { credits: 1, quantity: 3_000 });
    const last = (await issue(leaked.secret, { credits: 1, quantity: 200 })).body;
    // 整体操作做完第一批的时候：删掉甲最新的一批，乙接着生成同样多的，正好用上空出来的位置
    const running = act({ action, keyId: leaked.id, reason: "密钥泄露" });
    await new Promise((resolve) => setImmediate(resolve));
    const [{ position }] = rows("SELECT MAX(rowid) AS position FROM redeem_codes");
    assert.deepEqual((await act({ action: "delete", batchId: last.batchId })).body, { changed: 200, skipped: 0 });
    const sold = (await issue(other.secret, { credits: 1, quantity: 200 })).body;
    assert.deepEqual(rows("SELECT MAX(rowid) AS position FROM redeem_codes"), [{ position }], "位置确实被重用了");
    assert.deepEqual((await running).body, { changed: 3_000, skipped: 200 }, action);
    assert.deepEqual(rows("SELECT state, COUNT(*) AS n FROM redeem_codes WHERE batch_id = ? GROUP BY state", sold.batchId), [{ state: "active", n: 200 }], action);
    assert.equal((await redeem(bob, sold.codes[199].code)).status, 200);
    const entries = (await logs(`action=${outcome[action as keyof typeof outcome]}`)).filter(({ keyId }) => keyId === leaked.id);
    assert.deepEqual(entries.map(({ quantity }) => quantity), [3_000]);
  }
  assertBooks();
});

test("each step checks again that the codes belong to what was chosen", async () => {
  await open();
  const [mine, other] = [await makeKey(), await makeKey({ name: "另一个" })];
  const own = (await issue(mine.secret, { quantity: 2 })).body;
  const foreign = (await issue(other.secret, { quantity: 2 })).body;
  const ids = listCodeIds(db.getDb(), { now: "" });
  const change = (filter: object) => db.atomic((database) => changeCodes(database, "void", { ...filter, ids, now: "" }, { reason: "", actor: { name: "x", email: null }, now: new Date().toISOString(), isWhole: true })).codes;
  assert.deepEqual([ids.length, change({ batchId: own.batchId }), change({ keyId: mine.id }), change({ keyId: other.id, createdSince: "2999-01-01" })], [4, 2, 0, 0]);
  assert.deepEqual((await Promise.all(foreign.codes.map(({ code }: { code: string }) => find(code)))).map(({ status }) => status), ["active", "active"]);
});

test("the same request arriving many times at once, from several processes, makes one batch", async () => {
  await open();
  const { id } = await makeKey();
  db.closeDb();
  const results = await runRace<string[]>("redeem-issue-worker.ts", Array.from({ length: 4 }, () => [appConfig.databasePath, id]));
  // 每个进程：同一个标识调用 5 次，再不带标识抢着发，直到超过上限
  assert.equal(new Set(results.flatMap((list) => list.slice(0, 5))).size, 1);
  assert.equal((await list("source=api&pageSize=1")).totals.credits, 10_000, "几个进程合计也不会超过每日上限");
  assert.ok(results.flatMap((list) => list.slice(5)).some((result) => result === "daily_limit_exceeded"));
});

test("a key cannot give out more than its limits, counted over any 24 hours", async () => {
  await open({ maxQuantity: 40, maxCreditsPerCode: 4_000 });
  const { secret } = await makeKey();
  const code = async (body: object, wait = 0) => (await later(wait, () => issue(secret, body))).body.code ?? "ok";
  assert.deepEqual([await code({ credits: 4_001 }), await code({ credits: 1, quantity: 41 }), await code({ credits: 2_501, quantity: 2 })], ["too_many_credits", "too_many_codes", "call_limit_exceeded"]);
  assert.deepEqual([await code({ credits: 2_500, quantity: 2 }), await code({ credits: 2_500, quantity: 2 }), await code({ credits: 1 })], ["ok", "ok", "daily_limit_exceeded"]);
  const refused = await issue(secret, { credits: 1 });
  assert.deepEqual([refused.status, refused.body.error], [403, "超过这个密钥 24 小时内的上限：已发 10000，本次 1，最多 10000 积分"]);
  assert.equal(await code({ credits: 1 }, 23 * 3_600_000), "daily_limit_exceeded", "过了零点也不会重新计算");
  assert.equal(await code({ credits: 1 }, 25 * 3_600_000), "ok");
  // 作废不退回额度，否则能反复发
  const { id: other, secret: small } = await makeKey({ name: "小额", dailyCredits: 100, maxCreditsPerCall: 100 });
  const [made] = (await issue(small, { credits: 100 })).body.codes;
  await call(voidRoute, small, { code: made.code });
  assert.equal((await issue(small, { credits: 1 })).body.code, "daily_limit_exceeded");
  // 后台看得出异常
  const alerts = (await readSettings()).alerts.filter(({ kind }) => kind !== "key_created");
  assert.deepEqual(alerts.map(({ count, keyName, kind }) => [kind, keyName, count]).sort(), [["key_limit", "发卡平台", 4], ["key_limit", "小额", 1]].sort());
  assert.deepEqual((await keys()).find(({ id }) => id === other)?.callsLast24h, { total: 3, refused: 1 });
});

test("while redeeming is switched off no new codes are made, but sold ones can still be checked and voided", async () => {
  await open();
  const { secret } = await makeKey();
  const [{ code }] = (await issue(secret)).body.codes;
  await saveSettings({ enabled: false });
  assert.deepEqual([(await issue(secret)).status, (await issue(secret)).body.code], [403, "redeem_disabled"]);
  assert.equal((await call(queryRoute, secret, { code })).body.status, "active");
  assert.equal((await call(voidRoute, secret, { code })).body.status, "voided");
});

// ---- 来源 IP ----

test("a key tied to addresses only works from there", async () => {
  await open();
  const { secret } = await makeKey({ allowedIps: ["203.0.113.7", "198.51.100.0/24", "2001:db8:5::/48"] });
  const code = async (ip: string) => (await issue(secret, { credits: 1 }, { ip })).body.code ?? "ok";
  assert.deepEqual([await code("203.0.113.7"), await code("198.51.100.200"), await code("2001:db8:5:9::1"), await code("::ffff:203.0.113.7")], ["ok", "ok", "ok", "ok"]);
  assert.deepEqual([await code("203.0.113.8"), await code("2001:db8:6::1"), await code("")], ["ip_not_allowed", "ip_not_allowed", "ip_not_allowed"]);
  assert.match((await issue(secret, {}, { ip: "203.0.113.8" })).body.error, /203\.0\.113\.8/);
  assert.equal((await issue(secret, {}, { ip: "203.0.113.8", headers: { "x-forwarded-for": "203.0.113.7" } })).body.code, "ip_not_allowed", "只信任指定的请求头");
  assert.ok((await readSettings()).alerts.some(({ count, kind }) => kind === "key_ip" && count === 5));
  assert.deepEqual([(await send(keysRoute.GET, admin)).body.ipReliable, isIpAllowed("unknown", ["0.0.0.0/0"]), isIpAllowed("unknown", [])], [true, false, true]);
  appConfig.trustedProxyIpHeader = "";
  assert.equal((await send(keysRoute.GET, admin)).body.ipReliable, false, "没有指定信任哪个请求头时，要提醒管理员");
});

// ---- 查询和作废 ----

test("a sold code can be looked up and, until redeemed, taken back", async () => {
  await open();
  const { secret } = await makeKey();
  const { codes } = (await issue(secret, { quantity: 3, validDays: 1 })).body;
  const [sold, returned, stale] = codes.map(({ code }: { code: string }) => code);
  const fresh = await call(queryRoute, secret, { code: sold.toLowerCase().replaceAll("-", "") });
  assert.deepEqual(Object.keys(fresh.body).sort(), ["code", "createdAt", "credits", "expiresAt", "redeemedAt", "status"], "不透露是谁兑换的");
  assert.deepEqual([fresh.body.code, fresh.body.credits, fresh.body.status, fresh.body.redeemedAt], [sold, 100, "active", null]);
  await redeem(alice, sold);
  const used = (await call(queryRoute, secret, { code: sold })).body;
  assert.ok(used.status === "used" && Math.abs(Date.parse(used.redeemedAt) - Date.now()) < 5_000);
  assert.deepEqual([(await call(voidRoute, secret, { code: sold })).status, (await call(voidRoute, secret, { code: sold })).body.code], [409, "already_redeemed"]);
  // 作废，重试也成功；之后不能兑换
  for (let index = 0; index < 2; index += 1) assert.deepEqual([(await call(voidRoute, secret, { code: returned, reason: "买家退款" })).status, (await call(queryRoute, secret, { code: returned })).body.status], [200, "voided"]);
  assert.equal((await redeem(bob, returned)).body.code, "redeem_invalid");
  assert.deepEqual((await logs("action=voided")).map(({ actorName, credits, detail, quantity }) => [actorName, quantity, credits, detail]), [["发卡平台", 1, 100, `${returned.slice(0, 4)}****${returned.slice(-4)}，买家退款`]], "重试不会再记一次");
  assert.equal((await list("status=voided")).codes[0].disableReason, "买家退款");
  // 整个批次停用再启用，作废过的不会跟着恢复
  const [{ batchId }] = (await list(`q=${returned}`)).codes;
  await act({ action: "disable", batchId });
  await act({ action: "enable", batchId });
  assert.deepEqual([(await call(queryRoute, secret, { code: returned })).body.status, (await call(queryRoute, secret, { code: stale })).body.status], ["voided", "active"]);
  run("UPDATE redeem_codes SET expires_at = '2026-01-01T00:00:00.000Z'");
  assert.equal((await call(queryRoute, secret, { code: stale })).body.status, "expired");
  assertBooks();
});

test("a refund confirmed by the API is final, even if the code was stopped by an admin at that moment", async () => {
  await open();
  const { secret } = await makeKey();
  for (const single of [true, false]) {
    const { batchId, codes: [{ code }, { code: sibling }] } = (await issue(secret, { quantity: 2 })).body;
    const { id } = await find(code);
    await act(single ? { action: "disable", ids: [id], reason: "核实中" } : { action: "disable", batchId, reason: "价格写错" });
    assert.equal((await call(queryRoute, secret, { code })).body.status, "disabled", "停用的还可能恢复，发卡平台不能据此退款");
    const voided = await call(voidRoute, secret, { code, reason: "买家退款" });
    assert.deepEqual([voided.status, voided.body.status, (await call(voidRoute, secret, { code })).status], [200, "voided", 200]);
    const [log, ...rest] = (await logs("action=voided")).filter((entry) => entry.batchId === batchId);
    assert.deepEqual([log.detail.endsWith("，买家退款"), log.actorName, rest.length], [true, "发卡平台", 0], "只记一次");
    assert.deepEqual((await calls("pageSize=2")).calls.map(({ action, quantity }) => [action, quantity]), [["void", null], ["void", 1]], "重复的那次没有作废任何东西");
    await act({ action: "enable", batchId });
    await act({ action: "enable", ids: [id] });
    assert.deepEqual([(await call(queryRoute, secret, { code })).body.status, (await redeem(alice, code)).body.code, (await find(code)).disableReason], ["voided", "redeem_invalid", "买家退款"]);
    assert.equal((await redeem(alice, sibling)).status, 200, "同一批的其他卡密照常恢复");
  }
  assertBooks();
});

test("a key switched off while the request is still arriving gets nothing", async () => {
  await open();
  for (const [route, body] of [[issueRoute, { credits: 100 }], [voidRoute, null]] as const) {
    const { id, secret } = await makeKey();
    const [{ code }] = (await issue(secret)).body.codes;
    const before = (await list()).total;
    const text = JSON.stringify(body ?? { code });
    const slow = new ReadableStream<Uint8Array>({
      async start(controller) {
        controller.enqueue(new TextEncoder().encode(text.slice(0, 5)));
        await change(id, { enabled: false });
        controller.enqueue(new TextEncoder().encode(text.slice(5)));
        controller.close();
      },
    });
    const request = new NextRequest("https://site.example/", { method: "POST", headers: { authorization: `Bearer ${secret}`, "cf-connecting-ip": freshAddress() }, body: slow, duplex: "half" } as never);
    const response = await route.POST(request);
    assert.deepEqual([response.status, (await response.json()).code], [403, "api_key_disabled"]);
    assert.deepEqual([(await list()).total, (await find(code)).status], [before, "active"]);
  }
});

test("a key can neither find nor void codes that were not made through the API", async () => {
  await open();
  const { secret } = await makeKey();
  const { codes: [own] } = await generate();
  const answers = [];
  for (const code of [own, "K7Q2-M9XR-TWPA", "什么都不是", ""]) for (const route of [queryRoute, voidRoute]) answers.push(await call(route, secret, { code }));
  assert.deepEqual([new Set(answers.map(({ text }) => text)).size, answers[0].status, answers[0].body.code], [1, 404, "code_not_found"]);
  assert.equal((await redeem(alice, own)).status, 200);
  // 换了密钥之后，新密钥仍能处理旧密钥发的
  const [{ code }] = (await issue(secret)).body.codes;
  const next = await makeKey({ name: "新密钥" });
  assert.equal((await call(voidRoute, next.secret, { code })).status, 200);
});

// ---- 错误、限频和记录 ----

test("every error has a code, says nothing about the inside, and quotes nothing back", async () => {
  await open();
  const { secret } = await makeKey();
  const cases: Array<[unknown, number, string]> = [
    [{}, 400, "invalid_request"], [{ credits: "100" }, 400, "invalid_request"], [{ credits: 1, quantity: 0 }, 400, "invalid_request"], [{ credits: 1, validDays: 0 }, 400, "invalid_request"],
    [{ credits: 1, maxUses: 5 }, 400, "invalid_request"], [[], 400, "invalid_request"], [null, 400, "invalid_request"],
  ];
  for (const [body, status, code] of cases) {
    const answer = await call(issueRoute, secret, body);
    assert.deepEqual([answer.status, answer.body.code, typeof answer.body.error], [status, code, "string"], JSON.stringify(body));
  }
  // 说明一律是中文，并且指出是哪一项
  const message = async (route: { POST: unknown }, body: unknown) => (await call(route, secret, body)).body.error as string;
  assert.deepEqual(await Promise.all([
    message(issueRoute, []), message(issueRoute, { credits: 1, maxUses: 5 }), message(issueRoute, { credits: 1, note: 5 }), message(issueRoute, { credits: 1, requestId: 5 }), message(issueRoute, {}),
    message(voidRoute, { code: "ABCDEFGH", reason: 5 }), message(queryRoute, { code: 5 }), message(queryRoute, { code: "x".repeat(301) }),
  ]), ["请求体必须是一个 JSON 对象", "不认识的参数：maxUses", "note 的格式不正确", "requestId 的格式不正确", "请填写积分", "reason 的格式不正确", "code 的格式不正确", "code 的格式不正确"]);
  const broken = await call(issueRoute, secret, undefined, { raw: '{"credits": 1, "note": "SECRET' });
  assert.deepEqual([broken.status, broken.body.code, broken.text.includes("SECRET")], [400, "invalid_request", false]);
  assert.deepEqual([(await call(issueRoute, secret, undefined, { raw: `{"note":"${"x".repeat(20_000)}"}` })).body.code], ["request_too_large"]);
  run("CREATE TRIGGER broken BEFORE INSERT ON redeem_codes BEGIN SELECT RAISE(ABORT, 'inside'); END");
  const failed = await issue(secret, { requestId: "retry-me" });
  assert.deepEqual([failed.status, failed.body], [500, { error: "服务器处理失败，请用相同的 requestId 重试", code: "internal_error" }]);
  run("DROP TRIGGER broken");
  assert.equal(rows("SELECT * FROM redeem_batches").length, 0, "失败时什么都没有留下");
  assert.deepEqual([(await issue(secret, { requestId: "retry-me" })).status, (await list()).total], [201, 1]);
});

test("calls are limited per key, wrong keys per address, and neither can fill the database", async () => {
  await open();
  const [first, second] = [await makeKey(), await makeKey({ name: "另一个" })];
  const statuses: number[] = [];
  for (let index = 0; index < apiLimits.callsPerMinute + 40; index += 1) statuses.push((await call(queryRoute, first.secret, { code: "ABCDEFGHJK" })).status);
  assert.deepEqual([statuses.filter((status) => status === 404).length, statuses.at(-1)], [apiLimits.callsPerMinute, 429]);
  assert.equal((await call(queryRoute, second.secret, { code: "ABCDEFGHJK" })).status, 404, "其他密钥不受影响");
  assert.ok((await calls(`keyId=${first.id}`)).total <= 31, "反复被拒绝的只记一部分");
  assert.equal((await later(61_000, () => issue(first.secret))).status, 201);
  assert.equal((await calls(`keyId=${first.id}`)).calls[0].status, 201, "成功的一定会记下");
  const ip = freshAddress();
  const wrong: number[] = [];
  for (let index = 0; index < 60; index += 1) wrong.push((await issue(`isk_aaaaaaaaaa_${"x".repeat(43)}`, {}, { ip })).status);
  assert.deepEqual([wrong.filter((status) => status === 401).length, wrong.at(-1)], [apiLimits.wrongKeysPerMinute, 429]);
  for (let index = 0; index < 100; index += 1) await issue(null);
  assert.ok(Number(rows("SELECT COUNT(*) AS n FROM redeem_calls WHERE key_id IS NULL")[0].n) <= 30);
  // 同一来源的错误密钥用完次数，不影响用正确密钥的调用
  assert.equal((await issue(second.secret, {}, { ip })).status, 201);
  assert.ok((await readSettings()).alerts.some(({ kind }) => kind === "key_unknown"));
  assert.ok((await calls("refused=yes")).calls.every(({ error }) => error !== null));
});

test("records of calls that changed nothing are limited in number, so nobody can fill the database with them", async () => {
  await open();
  const { id, secret } = await makeKey();
  const [{ code }] = (await issue(secret, { requestId: "o-1" })).body.codes;
  await call(voidRoute, secret, { code });
  const insert = (count: number, key: string | null, ago: string, error: string | null) => run(
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO redeem_calls (id, key_id, action, status, error, ip, created_at) SELECT hex(randomblob(9)), NULLIF(?, ''), 'query', 1, NULLIF(?, ''), 'x', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', ?) FROM n",
    count, key ?? "", error ?? "", ago,
  );
  await issue(secret, { requestId: "o-1" });
  await issue(secret, { requestId: "o-1", note: "x" });
  insert(1_500, null, "-1 minutes", "invalid_api_key");
  insert(5, id, "-8 days", "ip_not_allowed");
  insert(5, id, "-8 days", null);
  insert(5, id, "-8 days", "request_id_conflict");
  insert(7, id, "-6 days", "ip_not_allowed");
  run("UPDATE redeem_calls SET created_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-80 days') WHERE action IN ('issue', 'void') AND error IS NULL");
  await runMaintenance();
  assert.deepEqual(rows("SELECT key_id IS NULL AS unknown, action, COUNT(*) AS n FROM redeem_calls GROUP BY 1, 2 ORDER BY 1, 2"), [
    { unknown: 0, action: "issue", n: 2 }, { unknown: 0, action: "query", n: 7 }, { unknown: 0, action: "replay", n: 1 }, { unknown: 0, action: "void", n: 1 }, { unknown: 1, action: "query", n: 1_000 },
  ]);
  insert(50_010, id, "-1 minutes", null);
  await runMaintenance();
  assert.equal(rows("SELECT COUNT(*) AS n FROM redeem_calls WHERE action = 'query' AND key_id IS NOT NULL")[0].n, 50_000);
  assert.deepEqual(rows("SELECT action, error FROM redeem_calls WHERE action IN ('issue', 'replay') ORDER BY action, error"), [{ action: "issue", error: null }, { action: "issue", error: "request_id_conflict" }, { action: "replay", error: null }], "大量查询挤不掉与重取有关的记录");
});

test("call records are kept for three months, what was made is kept forever", async () => {
  await open();
  const { secret } = await makeKey();
  await issue(secret);
  run("UPDATE redeem_calls SET created_at = '2026-01-01T00:00:00.000Z'");
  run("UPDATE redeem_logs SET created_at = '2026-01-01T00:00:00.000Z'");
  await issue(secret);
  await runMaintenance();
  assert.deepEqual([(await calls()).total, (await logs("action=issued")).length, (await list()).total], [1, 2, 2]);
});

test("money made through a key adds up with everything else", async () => {
  await open();
  const { secret } = await makeKey();
  const issuedCodes = (await issue(secret, { credits: 10, quantity: 6 })).body.codes.map(({ code }: { code: string }) => code);
  const own = (await generate({ quantity: 4, credits: 5 })).codes;
  await act({ action: "disable", ids: [(await list(`q=${issuedCodes[5]}`)).codes[0].id] });
  for (const code of [...issuedCodes, ...own]) await redeem(code.charCodeAt(0) % 2 ? alice : bob, code);
  assert.equal(balance(alice) + balance(bob), 5 * 10 + 4 * 5);
  const { totals } = await list();
  assert.deepEqual(totals, { codes: 10, credits: 80, redeemedCodes: 9, redeemedCredits: 70 });
  assertBooks();
});
