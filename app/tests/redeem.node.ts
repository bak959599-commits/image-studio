// 卡密兑换：用户兑换、后台生成和管理。开放接口见 redeem-api.node.ts，卡密的写法见 redeem-code.test.ts。
import { test } from "node:test";
import assert from "node:assert/strict";
import * as adminLedgerRoute from "../app/api/admin/credits/ledger/route";
import * as batchesRoute from "../app/api/admin/redeem/batches/route";
import * as callsRoute from "../app/api/admin/redeem/calls/route";
import * as codeRoute from "../app/api/admin/redeem/codes/[id]/route";
import * as actionsRoute from "../app/api/admin/redeem/codes/actions/route";
import * as exportRoute from "../app/api/admin/redeem/codes/export/route";
import * as manualRoute from "../app/api/admin/redeem/codes/manual/route";
import * as codesRoute from "../app/api/admin/redeem/codes/route";
import * as searchRoute from "../app/api/admin/redeem/codes/search/route";
import * as keyRoute from "../app/api/admin/redeem/keys/[id]/route";
import * as keysRoute from "../app/api/admin/redeem/keys/route";
import * as logRoute from "../app/api/admin/redeem/logs/[id]/route";
import * as logsRoute from "../app/api/admin/redeem/logs/route";
import * as settingsRoute from "../app/api/admin/redeem/settings/route";
import * as ledgerRoute from "../app/api/credits/ledger/route";
import * as redeemRoute from "../app/api/redeem/route";
import * as siteSettingsRoute from "../app/api/site-settings/route";
import { createUserSession } from "../lib/auth";
import { appConfig } from "../lib/config";
import * as db from "../lib/db";
import { assertCreditsAvailable } from "../lib/permissions";
import { redeemFailureAlert } from "../lib/rate-limit";
import { redeemCode } from "../lib/redeem";
import { generateCode, normalizeCode } from "../lib/redeem-code";
import { claimUse, insertBatch, isBroadPrefix, listCodes, sumCodes } from "../lib/redeem-store";
import type { CodeFilter } from "../lib/redeem-store";
import { runRace } from "./fixtures/race";
import {
  act, add, addUser, admin, alice, assertBooks, balance, bob, codesOf, exportFile, find, freshAddress, generate, later, list, open, password, readSettings, redeem, rows, run, saveSettings, send,
} from "./fixtures/redeem-harness";

const invalid = "卡密无效或已被使用。请检查是否复制完整；仍然不行请联系卖家";
const unknownCode = () => generateCode();

// ---- 兑换 ----

test("a code turns into credits once, and the ledger says where they came from without showing the code", async () => {
  await open();
  const { codes: [code] } = await generate({ note: "双十二", prefix: "vip" });
  const { body, status } = await redeem(alice, code);
  const masked = `${normalizeCode(code)?.slice(0, 4)}****${code.slice(-4)}`;
  assert.deepEqual([status, body.credits, body.balance, body.code], [200, 1000, 1000, masked]);
  assert.equal(balance(), 1000);
  assertBooks();
  const [own] = (await send(ledgerRoute.GET, alice)).body.entries;
  assert.deepEqual([own.type, own.balanceDelta, own.allowanceDelta, own.note, own.rechargeOrderNo], ["topup", 1000, 0, `卡密兑换 ${masked}`, null]);
  const everything = [(await send(ledgerRoute.GET, alice)).text, JSON.stringify(body)].join();
  assert.ok(!everything.includes(code) && !everything.includes(normalizeCode(code) as string) && !everything.includes("双十二"), "用户看不到完整的卡密和备注");
  // 管理员从流水能找到这张卡密
  const [entry] = (await send(adminLedgerRoute.GET, admin, { url: `/?userId=${alice}` })).body.entries;
  const found = (await send(codeRoute.GET, admin, { id: entry.redeemCodeId })).body;
  assert.deepEqual([found.code.code, found.code.status, found.redemptions.map(({ credits, userEmail }: { credits: number; userEmail: string }) => [userEmail, credits])], [code, "used", [["alice@example.test", 1000]]]);
});

test("nobody can use a single-use code again, and only its owner is told why", async () => {
  await open();
  const { codes: [code] } = await generate();
  await redeem(alice, code);
  const again = await redeem(alice, code);
  assert.deepEqual([again.status, again.body.code, /已经兑换过.*1000 积分已经到账/.test(again.body.error)], [409, "already_redeemed", true]);
  const other = await redeem(bob, code);
  assert.deepEqual([other.status, other.body.code, other.body.error], [400, "redeem_invalid", invalid]);
  assert.deepEqual([balance(alice), balance(bob)], [1000, 0]);
  assertBooks();
});

test("codes pasted from a shop work whatever happened to their case, spaces and dashes", async () => {
  await open();
  const { codes } = await generate({ quantity: 6 });
  const ways = [(code: string) => code.toLowerCase(), (code: string) => code.replaceAll("-", ""), (code: string) => ` ${code.replaceAll("-", " ")}\r\n`, (code: string) => code.replaceAll("-", "—"), (code: string) => `\u200B${code}\uFEFF`, (code: string) => code.replace(/[A-Z0-9-]/g, (character) => String.fromCharCode(character.charCodeAt(0) + 0xfee0))];
  for (const [index, way] of ways.entries()) assert.equal((await redeem(alice, way(codes[index]))).status, 200, way(codes[index]));
  assert.equal(balance(), 6000);
});

test("unknown, used up, disabled and deleted codes get the very same answer; expired ones say so", async () => {
  await open();
  const { codes: [used, disabled, deleted, expired, expiredAndDisabled] } = await generate({ quantity: 5, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  await redeem(bob, used);
  const idOf = async (code: string) => (await list(`q=${encodeURIComponent(code)}`)).codes[0].id;
  await act({ action: "disable", ids: [await idOf(disabled), await idOf(expiredAndDisabled)] });
  await act({ action: "delete", ids: [await idOf(deleted)] });
  const answers = [];
  for (const code of [unknownCode(), used, disabled, deleted]) answers.push(await redeem(alice, code));
  assert.deepEqual(new Set(answers.map(({ status, text }) => `${status} ${text}`)).size, 1, "完全相同");
  assert.deepEqual([answers[0].status, answers[0].body], [400, { error: invalid, code: "redeem_invalid" }]);
  run("UPDATE redeem_codes SET expires_at = '2026-01-01T00:00:00.000Z'");
  assert.deepEqual([(await redeem(alice, expired)).body.code, (await redeem(alice, expiredAndDisabled)).body.code, (await redeem(alice, used)).body.code], ["redeem_expired", "redeem_invalid", "redeem_invalid"]);
  // 重新启用、去掉有效期之后又能用
  run("UPDATE redeem_codes SET expires_at = NULL");
  await act({ action: "enable", ids: [await idOf(disabled)] });
  assert.equal((await redeem(alice, disabled)).status, 200);
  assert.equal(balance(), 1000);
  assertBooks();
});

test("a code is good until the very end of its validity", async () => {
  await open();
  const { codes: [first, second] } = await generate({ quantity: 2, expiresAt: new Date(Date.now() + 60_000).toISOString() });
  assert.equal((await redeem(alice, first)).status, 200);
  run("UPDATE redeem_codes SET expires_at = ?", new Date(Date.now() - 1).toISOString());
  assert.equal((await redeem(alice, second)).body.code, "redeem_expired");
});

test("a code for many people: each once, never more than its limit", async () => {
  await open();
  const { codes: [code] } = await generate({ credits: 50, maxUses: 3 });
  const people = [alice, bob, addUser("carol"), addUser("dave")];
  const results: string[] = [];
  for (const user of people) results.push((await redeem(user, code)).body.code ?? "");
  assert.deepEqual(results.map((text) => (text.includes("****") ? "ok" : text)), ["ok", "ok", "ok", "redeem_invalid"]);
  assert.equal((await redeem(alice, code)).body.code, "already_redeemed");
  assert.deepEqual(people.map((user) => balance(user)), [50, 50, 50, 0]);
  const [listed] = (await list()).codes;
  assert.deepEqual([listed.usedCount, listed.maxUses, listed.status, listed.lastRedemption?.userName], [3, 3, "used", "carol"]);
  assertBooks();
  // 数据库自己也不允许超发、重复兑换和重复入账
  assert.throws(() => run("UPDATE redeem_codes SET used_count = used_count + 1"), /CHECK constraint/);
  assert.throws(() => run("INSERT INTO redeem_redemptions SELECT 'x', code_id, user_id, credits, created_at FROM redeem_redemptions LIMIT 1"), /UNIQUE constraint/);
  assert.throws(() => run("UPDATE credit_ledger SET user_id = ? WHERE user_id = ?", alice, bob), /UNIQUE constraint/);
});

test("separate processes redeeming the same codes at the same moment never give out more than there is", async () => {
  await open();
  const { codes: singles } = await generate({ quantity: 40, credits: 7 });
  const { codes: [shared] } = await generate({ credits: 11, maxUses: 5 });
  const people = Array.from({ length: 8 }, (_, index) => addUser(`racer${index}`));
  db.closeDb();
  // 每个进程两个用户，每一拍都抢同一张卡密，最后各抢两次那张多次卡密
  const races = await runRace<{ results: Array<number | string>; from: number; to: number }>("redeem-worker.ts", Array.from({ length: 4 }, (_, index) => {
    const mine = people.slice(index * 2, index * 2 + 2);
    return [appConfig.databasePath, ...singles.map((code, position) => `${mine[position % 2]}=${code}`), ...mine.flatMap((user) => [`${user}=${shared}`, `${user}=${shared}`])];
  }));
  const all = races.flatMap(({ results }) => results);
  assert.deepEqual([all.filter((result) => result === 7).length, all.filter((result) => result === 11).length], [40, 5]);
  assert.ok(all.every((result) => [7, 11, "redeem_invalid", "already_redeemed"].includes(result)), JSON.stringify(new Set(all)));
  assert.ok(Math.max(...races.map(({ from }) => from)) < Math.min(...races.map(({ to }) => to)), "几个进程应当是同时在抢");
  assert.equal(people.reduce((sum, user) => sum + balance(user), 0), 40 * 7 + 5 * 11);
  assertBooks();
});

test("if any step fails nothing happens at all, and the code can still be used", async () => {
  await open();
  const { codes: [code] } = await generate();
  for (const table of ["redeem_redemptions", "credit_ledger"]) {
    run(`CREATE TRIGGER broken BEFORE INSERT ON ${table} BEGIN SELECT RAISE(ABORT, 'injected'); END`);
    assert.equal((await redeem(alice, code)).status, 500);
    run("DROP TRIGGER broken");
    assert.deepEqual([balance(), (await list()).codes[0].usedCount, rows("SELECT * FROM redeem_redemptions").length], [0, 0, 0], table);
  }
  assert.equal((await redeem(alice, code)).status, 200);
  assertBooks();
});

test("a code is not wasted on an account that disappeared or was disabled while the request was read", async () => {
  await open();
  const { codes: [code] } = await generate();
  assert.throws(() => redeemCode("usr_missing", code), /请先登录/);
  db.updateUser(bob, { status: "disabled" });
  assert.throws(() => redeemCode(bob, code), /请先登录/);
  assert.equal((await list()).codes[0].usedCount, 0);
});

test("what is not a code at all is answered helpfully and does not count as a guess", async () => {
  await open();
  for (const text of ["卡密：ABCDE-23456", "abc", "A".repeat(200), "' OR 1=1 --"]) {
    const { body, status } = await redeem(alice, text);
    assert.deepEqual([status, body.code], [400, "redeem_format"], text);
  }
  for (const [body, words] of [[{}, /请填写卡密/], [{ code: "  " }, /请填写卡密/], [{ code: 12345678 }, /请填写卡密/], [{ code: "A".repeat(301) }, /格式不正确/], [{ code: "ABCDEFGH", extra: 1 }, /extra/]] as const) {
    const answer = await send(redeemRoute.POST, alice, { method: "POST", body });
    assert.ok(answer.status === 400 && words.test(answer.body.error), JSON.stringify(answer.body));
  }
  assert.equal((await send(redeemRoute.POST, alice, { method: "POST", raw: JSON.stringify({ code: "x".repeat(5_000) }) })).status, 413);
  // 写法不对的，以及自己兑换过的，都不是在猜
  const { codes: [code] } = await generate();
  for (let index = 0; index < 11; index += 1) await redeem(alice, index % 2 ? code : "abc");
  assert.equal((await redeem(alice, unknownCode())).body.code, "redeem_invalid", "前面这些都没有计入失败次数");
});

test("expired codes count as guesses too: they show that a code is real", async () => {
  await open();
  const { codes: [code] } = await generate();
  run("UPDATE redeem_codes SET expires_at = '2026-01-01T00:00:00.000Z'");
  for (let index = 0; index < 10; index += 1) assert.equal((await redeem(alice, code)).body.code, "redeem_expired");
  assert.equal((await redeem(alice, code)).body.code, "too_many_failures");
});

test("taking a use checks everything by itself, not only the caller", async () => {
  await generate();
  const [{ id }] = rows("SELECT id FROM redeem_codes") as Array<{ id: string }>;
  const now = new Date().toISOString();
  const take = (state: string) => {
    run(`UPDATE redeem_codes SET used_count = 0, disabled_at = NULL, voided_at = NULL, expires_at = NULL`);
    run(`UPDATE redeem_codes SET ${state}`);
    return claimUse(db.getDb(), id, now);
  };
  assert.deepEqual([take("used_count = 1"), take("disabled_at = 'x'"), take("voided_at = 'x'"), take(`expires_at = '${now}'`), take("expires_at = '2999-01-01T00:00:00.000Z'"), take("used_count = 0")], [false, false, false, false, true, true]);
});

// ---- 防猜 ----

test("a user who keeps guessing has to wait, and a real code does not reset the count", async () => {
  await open();
  const { codes } = await generate({ quantity: 3 });
  for (let index = 0; index < 5; index += 1) assert.equal((await redeem(alice, unknownCode())).status, 400);
  assert.equal((await redeem(alice, codes[0])).status, 200);
  for (let index = 0; index < 5; index += 1) assert.equal((await redeem(alice, unknownCode())).status, 400);
  const blocked = await redeem(alice, codes[1]);
  assert.deepEqual([blocked.status, blocked.body.code, /约 30 分钟后/.test(blocked.body.error)], [429, "too_many_failures", true]);
  assert.equal(balance(), 1000, "被限制时，正确的卡密也不会用掉");
  assert.equal((await redeem(bob, codes[1])).status, 200, "其他用户不受影响");
  assert.equal((await later(29 * 60_000, () => redeem(alice, codes[2]))).status, 429);
  assert.equal((await later(31 * 60_000, () => redeem(alice, codes[2]))).status, 200);
});

/** 来源的次数已经用完：没有输错过的 fresh 只有系统随机生成的有效卡密能兑换；自己也用完了的 tired 一律不行 */
async function assertOnlyRandomCodesPass(fresh: string, tired: string, ip: string): Promise<void> {
  const { codes: [mine, his, used, stopped] } = await generate({ quantity: 4, credits: 3 });
  const manual = unknownCode();
  await add({ text: `${manual},5` });
  await redeem(bob, used);
  await act({ action: "disable", ids: [(await find(stopped)).id] });
  const before = balance(fresh);
  const answers = [];
  for (const code of [manual, unknownCode(), used, stopped, "abc"]) answers.push(await redeem(fresh, code, { ip }));
  assert.deepEqual([new Set(answers.map(({ status, text }) => `${status} ${text}`)).size, answers[0].status, /你所在的网络.*换个网络/.test(answers[0].body.error)], [1, 429, true], "有效的手动卡密和不存在的答复完全相同");
  assert.equal((await redeem(fresh, mine, { ip })).status, 200);
  assert.equal((await redeem(fresh, mine, { ip })).body.code, "already_redeemed", "断网重试的人要看得到已经到账");
  assert.equal(balance(fresh) - before, 3);
  const refused = await redeem(tired, his, { ip });
  assert.deepEqual([refused.status, refused.body.error.startsWith("输错次数过多")], [429, true]);
  assert.equal((await redeem(fresh, manual)).status, 200, "换个地方手动的也可以；被拦下的几次没有记成他自己输错");
}

test("many accounts behind one address share an allowance, unless the address is unknown", async () => {
  await open();
  const people = Array.from({ length: 8 }, (_, index) => addUser(`sock${index}`));
  const ip = freshAddress();
  for (let index = 0; index < 30; index += 1) assert.equal((await redeem(people[index % 4], unknownCode(), { ip })).status, 400);
  const tired = addUser("tired");
  for (let index = 0; index < 10; index += 1) await redeem(tired, unknownCode());
  await assertOnlyRandomCodesPass(people[5], tired, ip);
  // 同一个 IPv6 /48 里换着 /64
  for (let index = 0; index < 60; index += 1) await redeem(addUser(`v6-${index}`), unknownCode(), { ip: `2001:db8:77:${index.toString(16)}::1` });
  await assertOnlyRandomCodesPass(addUser("v6-fresh"), tired, "2001:db8:77:ffff::1");
  // 反向代理没有传来源地址：所有人看起来都一样，不能因此一起被锁
  for (let index = 0; index < 40; index += 1) assert.equal((await redeem(addUser(`anon${index}`), unknownCode(), { ip: "" })).status, 400);
});

test("a wave of failed attempts leaves one warning for the admin", async () => {
  await open();
  assert.deepEqual((await readSettings()).alerts, []);
  await later(100 * 60_000, async () => {
    for (let index = 0; index < redeemFailureAlert + 20; index += 1) await redeem(addUser(`g${index}`), unknownCode());
  });
  const alerts = (await later(100 * 60_000, () => readSettings())).alerts;
  assert.deepEqual(alerts.map(({ count, keyName, kind }) => [kind, keyName, count]), [["guessing", null, 1]]);
  assert.deepEqual((await later(26 * 3_600_000, () => readSettings())).alerts, [], "一天之后不再提醒");
});

test("submitting is limited per minute even with correct codes", async () => {
  await open();
  const { codes } = await generate({ quantity: 31, credits: 1 });
  const statuses: number[] = [];
  for (const code of codes) statuses.push((await redeem(alice, code)).status);
  assert.deepEqual([statuses.slice(0, 30).every((status) => status === 200), statuses[30]], [true, 429]);
});

// ---- 开关和设置 ----

test("while switched off nothing can be redeemed, and users learn nothing but that", async () => {
  assert.equal((await send(siteSettingsRoute.GET, null)).body.settings.redeemEnabled, false);
  const { codes: [code] } = await generate(); // 开启之前就可以先备好货
  await saveSettings({ description: "说明", currentPassword: password });
  assert.deepEqual((await send(redeemRoute.GET, alice)).body, { enabled: false });
  const refused = await redeem(alice, code);
  assert.deepEqual([refused.status, refused.body.code], [403, "redeem_disabled"]);
  await open({ purchaseUrl: "https://pay.ldxp.cn/shop/abc?x=1", currentPassword: password });
  assert.deepEqual((await send(redeemRoute.GET, alice)).body, { enabled: true, purchaseUrl: "https://pay.ldxp.cn/shop/abc?x=1", description: "说明" });
  assert.deepEqual([(await send(siteSettingsRoute.GET, null)).body.settings.redeemEnabled, (await send(siteSettingsRoute.GET, null)).body.settings.rechargeEnabled], [true, false], "与在线支付互不影响");
  assert.equal((await redeem(alice, code)).status, 200);
});

test("running out of credits points to topping up as soon as codes can be redeemed", async () => {
  const reason = () => {
    try {
      assertCreditsAvailable({ id: alice }, 5);
      return "";
    } catch (error) {
      return (error as Error).message;
    }
  };
  assert.match(reason(), /请联系管理员充值/);
  await open();
  assert.match(reason(), /请充值后再试/);
});

test("changing where people buy needs the password, like changing the receiving account", async () => {
  const link = { purchaseUrl: "https://shop.example.com/a" };
  assert.deepEqual([(await saveSettings(link)).body.code, (await saveSettings({ ...link, currentPassword: "wrong" })).body.code], ["password_required", "password_incorrect"]);
  assert.equal((await readSettings()).purchaseUrl, "");
  assert.equal((await saveSettings({ ...link, currentPassword: password })).status, 200);
  assert.equal((await saveSettings({ ...link, enabled: true, maxQuantity: 100 })).status, 200, "链接不变，改别的不需要");
  assert.equal((await saveSettings({ purchaseUrl: "https://evil.example/a" })).body.code, "password_required");
  // 说明就在链接旁边，写上别的付款方式与换掉链接是一样的
  const moved = { purchaseUrl: "", description: "店铺已搬家，请加微信购买" };
  assert.deepEqual([(await saveSettings(moved)).body.code, (await saveSettings({ description: moved.description })).body.code], ["password_required", "password_required"]);
  assert.equal((await saveSettings({ description: "购买后粘贴到这里", currentPassword: password })).status, 200);
  // 刚获得权限的管理员知道自己的密码，也不能马上改
  run("UPDATE users SET admin_since = ? WHERE id = ?", new Date().toISOString(), admin);
  assert.equal((await saveSettings({ purchaseUrl: "https://evil.example/a", currentPassword: password })).body.code, "admin_too_new");
  assert.equal((await saveSettings({ description: "请加微信购买", currentPassword: password })).body.code, "admin_too_new");
  assert.equal((await saveSettings({ purchaseUrl: "", description: "" })).status, 200, "清空是止损，不需要");
  for (const bad of ["javascript:alert(1)", "shop.example.com", "https://u:p@shop.example.com"]) assert.equal((await saveSettings({ purchaseUrl: bad, currentPassword: password })).body.code, "invalid_settings", bad);
  for (const bad of [{ maxQuantity: 0 }, { maxQuantity: 5_001 }, { maxCreditsPerCode: 10_000_001 }, { enabled: "yes" }, { unknown: 1 }]) assert.equal((await saveSettings(bad)).status, 400, JSON.stringify(bad));
  const { logs } = (await send(logsRoute.GET, admin, { url: "/?action=settings" })).body;
  assert.deepEqual([logs.length, logs[0].actorEmail, logs[0].detail], [4, "admin@example.test", "购买链接：https://shop.example.com/a → （空）；说明：购买后粘贴到这里 → （空）"]);
});

test("a setting changed by someone else while the password is checked is not overwritten", async () => {
  const saving = saveSettings({ purchaseUrl: "https://shop.example.com/a", currentPassword: password });
  await new Promise((resolve) => setImmediate(resolve));
  db.setAppSetting("redeem_settings", JSON.stringify({ enabled: true, purchaseUrl: "https://other.example/" }));
  assert.deepEqual([(await saving).body.code, (await readSettings()).purchaseUrl], ["settings_conflict", "https://other.example/"]);
});

// ---- 生成 ----

test("generating respects the limits, and records who made how many", async () => {
  await saveSettings({ maxQuantity: 10, maxCreditsPerCode: 5_000 });
  const attempt = async (body: object) => (await send(codesRoute.POST, admin, { method: "POST", body: { credits: 100, quantity: 1, ...body } })).body;
  assert.deepEqual([(await attempt({ quantity: 11 })).code, (await attempt({ credits: 5_001 })).code, (await attempt({ expiresAt: "2026-01-01T00:00:00Z" })).code], ["too_many_codes", "too_many_credits", "invalid_expiry"]);
  for (const bad of [{ credits: 0 }, { credits: -5 }, { credits: 1.5 }, { credits: "100" }, { quantity: 0 }, { maxUses: 0 }, { maxUses: 100_001 }, { expiresAt: "明天" }, { expiresAt: "2026-12-24T00:00:00+99:99" }, { prefix: "有" }, { prefix: "A".repeat(11) }, { note: "x".repeat(201) }, { code: "MINE" }]) {
    assert.equal(typeof (await attempt(bad)).error, "string", JSON.stringify(bad));
  }
  assert.equal((await list()).total, 0);
  const made = await send(codesRoute.POST, admin, { method: "POST", body: { credits: 100, quantity: 10, maxUses: 2, note: " 活动 ", prefix: "act", expiresAt: "2099-01-01T08:00:00+08:00" } });
  const { batch } = made.body;
  const codes = codesOf(batch.id);
  assert.ok(!made.text.includes(codes[0]), "要用导出接口取，才分得清哪些已经拿去卖");
  assert.ok(codes.length === 10 && codes.every((code: string) => /^ACT(-[2-9A-Z]{5}){5}$/.test(code)));
  assert.deepEqual([batch.source, batch.note, batch.credits, batch.quantity, batch.totalCredits, batch.maxUses, batch.expiresAt, batch.createdByEmail], ["generated", "活动", 100, 10, 2_000, 2, "2099-01-01T00:00:00.000Z", "admin@example.test"]);
  const [log] = (await send(logsRoute.GET, admin, { url: "/?action=generated" })).body.logs;
  assert.deepEqual([log.actorEmail, log.quantity, log.credits, log.batchId, log.detail], ["admin@example.test", 10, 2_000, batch.id, "活动"]);
});

test("a batch keeps its original numbers while its codes are used and removed", async () => {
  await open();
  const { batchId, codes } = await generate({ quantity: 5, credits: 10 });
  await generate({ quantity: 2 });
  await redeem(alice, codes[0]);
  const [, , third] = (await list(`batchId=${batchId}`)).codes;
  await act({ action: "delete", ids: [third.id] });
  const { batches, total } = (await send(batchesRoute.GET, admin)).body;
  assert.equal(total, 2);
  assert.deepEqual([batches[1].keyId, batches[1].requestId], [null, null]);
  assert.deepEqual([batches[1].id, batches[1].quantity, batches[1].totalCredits, batches[1].current], [batchId, 5, 50, { codes: 4, credits: 40, redeemedCodes: 1, redeemedCredits: 10 }]);
});

// ---- 手动添加 ----

test("lines from a card shop are understood in the usual formats", async () => {
  await open();
  const text = ["K7Q2-M9XR-TWPA,1000", "", "9f3k 27qx 8mpl，200", "QZPLMWXNVTRB\t300", "HJ4K8N2P6R9TVX----400", "7391846205738164|500", " W3E5R7T9Y2U4P6 ; 600 ", "B6N8M3K5J7H9G2"].join("\r\n");
  const { body, status } = await add({ text, credits: 50, note: "链动小铺" });
  assert.equal(status, 201, JSON.stringify(body));
  assert.deepEqual(codesOf(body.batch.id), ["K7Q2-M9XR-TWPA", "9f3k 27qx 8mpl", "QZPLMWXNVTRB", "HJ4K8N2P6R9TVX", "7391846205738164", "W3E5R7T9Y2U4P6", "B6N8M3K5J7H9G2"], "照原来的写法");
  assert.deepEqual([body.batch.credits, body.batch.totalCredits, body.batch.source], [null, 3_050, "manual"]);
  const credited: number[] = [];
  for (const code of ["k7q2m9xrtwpa", "9F3K-27QX-8MPL", "QZPLMWXNVTRB", "HJ4K8N2P6R9TVX", "7391846205738164", "W3E5R7T9Y2U4P6", "B6N8M3K5J7H9G2"]) credited.push((await redeem(alice, code)).body.credits);
  assert.deepEqual(credited, [1000, 200, 300, 400, 500, 600, 50]);
});

test("every bad line is pointed out, and nothing is saved until all are fixed", async () => {
  await add({ text: "K7Q2-M9XR-TWPA,1000" });
  const text = ["GOODCODE9X7Y3Z,100", "short,100", "中文卡密ABCDEFGH,100", "k7q2 m9xr twpa,5", "goodcode-9x7y3z,100", "QZPLMWXNVTRB", "HJ4K8N2P6R9TVX,abc", "W3E5R7T9Y2U4P6,0", "B6N8M3K5J7H9G2,100001", `${"A".repeat(400)},1`, "N4V6C8X2Z5L7,-3"].join("\n");
  const { body, status } = await add({ text });
  assert.deepEqual([status, body.code, body.batch], [400, "invalid_lines", undefined]);
  assert.deepEqual(body.counts, { format: 3, exists: 1, repeated: 1, credits: 5 });
  assert.deepEqual(body.problems.map(({ kind, line }: { kind: string; line: number }) => [line, kind]), [[2, "format"], [3, "format"], [4, "exists"], [5, "repeated"], [6, "credits"], [7, "credits"], [8, "credits"], [9, "credits"], [10, "format"], [11, "credits"]]);
  assert.match(body.problems[3].message, /与第 1 行相同/);
  assert.equal((await list()).total, 1);
  assert.deepEqual([(await add({ text: " \n\n" })).body.code, (await add({ text: Array.from({ length: 501 }, () => "x").join("\n") })).body.code, (await add({})).status], ["no_codes", "too_many_codes", 400]);
});

test("a number at the end that looks like credits never slips into the code unnoticed", async () => {
  const kinds = async (text: string, extra: object = {}) => (await add({ text, credits: 500, ...extra })).body.problems?.map(({ kind }: { kind: string }) => kind) ?? "saved";
  // 连续两个以上的短横线是分隔符，中文输入法的破折号和全角的也是
  for (const [index, mark] of ["--", "——", "－－－－", "———", " -- ", "\u2212\u2212"].entries()) {
    const code = `K7Q2-M9XR-TWP${"ABCDEFG"[index]}`;
    assert.equal(await kinds(`${code}${mark}1000`, { confirm: ["weak"] }), "saved", mark);
    assert.deepEqual([(await find(code)).code, (await find(code)).credits], [code, 1000], mark);
  }
  // 分不清的不能静默保存，要列出来
  for (const text of ["QZPL-MWXN-VTRB 1000", "QZPL-MWXN-VTRB—1000", "QZPL-MWXN-VTRB - 1000", "QZPL-MWXN-VTRB\u30001000", "QZPLMWXNVTRB-1000", "7391 8462 0573 8164"]) assert.deepEqual(await kinds(text), ["unclear"], text);
  assert.match((await add({ text: "QZPL-MWXN-VTRB 1000", credits: 500 })).body.problems[0].message, /1000.*“卡密,1000”/);
  assert.match((await add({ text: "QZPL-MWXN-VTRB 1000" })).body.problems[0].message, /没有写积分.*1000.*逗号/);
  assert.equal(await kinds("7391 8462 0573 8164", { confirm: ["unclear"] }), "saved", "本来就是这样写的，确认后可以");
  // 正常的写法不打扰
  assert.equal(await kinds("HJ4K-8N2P-1234\nVIP-BR5TX-24689\n9f3k 27qx 8mpl\nABCDEF 7391 8462,5\nWXYZ-QR 2468,5\nBKRTMW 7391"), "saved", "去掉末尾就不够 8 位的，那几位必定是卡密的一部分");
});

test("odd separators neither change a code silently nor hold up the site", async () => {
  const kinds = async (text: string) => (await add({ text, credits: 10 })).body.problems?.map(({ kind }: { kind: string }) => kind) ?? "saved";
  assert.deepEqual(await kinds("HJ4K8N2P6R9TVX----400----"), ["credits"], "不能变成另一张卡密");
  assert.deepEqual(await kinds("HJ4K8N2P6R9TVX,400,可用\nHJ4K8N2P6R9TVX,4 00\n,400\n----"), ["credits", "credits", "format", "format"]);
  assert.equal(await kinds("HJ4K8N2P6R9TVX----"), "saved", "只有分隔符时用统一的积分");
  assert.equal((await list("q=HJ4K8N2P6R9TVX")).codes[0].credits, 10);
  const startedAt = performance.now();
  await kinds(Array.from({ length: 500 }, () => `${"-".repeat(1_800)}|,`).join("\n"));
  assert.deepEqual(await kinds(`HJ4K8N2P${"- ".repeat(400_000)}X6R9TVX,5`), ["format"]);
  await kinds(Array.from({ length: 500 }, () => `ABCDEFGH${" -".repeat(145)}1x`).join("\n"));
  assert.ok(performance.now() - startedAt < 1_000);
});

test("codes that can be guessed need an explicit yes", async () => {
  const kinds = async (text: string) => {
    const { body, status } = await add({ text, credits: 10 });
    return [status, body.code, (body.problems ?? []).map(({ line, message }: { line: number; message: string }) => [line, message.replace("容易被猜到：", "")])];
  };
  const near = "与其他卡密只有几位不同，买到一张就能猜出别的";
  const asked = (...problems: Array<[number, string]>) => [409, "needs_confirmation", problems];
  assert.deepEqual(await kinds("VIP8888X\n1234567890123456"), asked([1, "太短"], [2, "是连续或重复的字符"]));
  // 编号类的，每张看起来都够长。编号在末尾、开头、中间，一次添加或分几次添加都要看得出来
  const series: Array<[string, string, string]> = [
    ["XKQMZTWR20270001", "XKQMZTWR20270002", "XKQMZTWR20270009"], ["0001XKQMZTWRPL", "0002XKQMZTWRPL", "0009XKQMZTWRPL"],
    ["SHOP-0001-2027VIP", "SHOP-0002-2027VIP", "SHOP-0500-2027VIP"], ["VIP2026-0001-SHOP", "VIP2026-0002-SHOP", "VIP2026-0033-SHOP"],
  ];
  for (const [first, second, later] of series) {
    assert.deepEqual(await kinds(`${first}\n${second}\nQZPLMWXNVTRB`), asked([1, near], [2, near]));
    assert.equal((await list(`q=${first}`)).total, 0, "确认之前什么都没有保存");
    assert.equal((await add({ text: first, credits: 10, confirm: ["weak"] })).status, 201);
    assert.deepEqual(await kinds(later), asked([1, near]), later);
  }
  const hundred = Array.from({ length: 100 }, (_, index) => `JY-${String(index + 1).padStart(4, "0")}-2027VIP`);
  assert.deepEqual((await add({ text: hundred.join("\n"), credits: 10 })).body.counts, { weak: 100 });
  await add({ text: "SHOP-0002-2027VIP", credits: 10, confirm: ["weak"], note: "店庆" });
  const [log] = (await send(logsRoute.GET, admin, { url: "/?action=added" })).body.logs;
  assert.deepEqual([log.detail, log.quantity, log.credits], ["店庆；管理员已确认：容易被猜到的 1 张", 1, 10]);
  // 确认过也不能绕过其他检查；确认了一种，不等于确认了另一种
  assert.equal((await add({ text: "SHOP-0002-2027VIP,10", confirm: ["weak"] })).body.code, "invalid_lines");
  const both = await add({ text: "11112222 1234", credits: 10 });
  assert.deepEqual([both.body.counts, both.body.problems.map(({ line }: { line: number }) => line), /有 1 行需要确认/.test(both.body.error)], [{ unclear: 1, weak: 1 }, [1, 1], true]);
  assert.deepEqual((await add({ text: "11112222 1234", credits: 10, confirm: ["weak"] })).body.counts, { unclear: 1 });
  assert.equal((await add({ text: "x", confirm: ["exists"] })).status, 400, "必须改的不能靠确认跳过");
});

test("thousands of random codes are not mistaken for a series, and checking them does not hold up the site", async () => {
  await saveSettings({ maxQuantity: 5_000 });
  const codes = Array.from({ length: 5_000 }, () => generateCode());
  let turns = 0;
  let isRunning = true;
  const count = () => {
    turns += 1;
    if (isRunning) setImmediate(count);
  };
  count();
  const { body, status } = await add({ text: codes.join("\n"), credits: 1 });
  isRunning = false;
  assert.equal(status, 201, body.error);
  assert.ok(turns >= 22, `25 位的卡密有 22 个位置要比较，中间只让出了 ${turns} 次`);
  const again = await add({ text: codes.map((_, index) => generateCode(index % 2 ? "VIP" : "SALE")).join("\n"), credits: 1 });
  assert.equal(again.status, 201, again.body.error);
});

test("the line that must be fixed is listed even behind hundreds of warnings", async () => {
  const text = [...Array.from({ length: 299 }, (_, index) => String(7_391_846_205 + index * 7_919_317).slice(0, 10)), "7391846205"];
  for (const confirm of [[], ["weak"]]) {
    const { body, status } = await add({ text: text.join("\n"), credits: 5, confirm });
    assert.deepEqual([status, body.code, body.counts.repeated, body.problems.length], [400, "invalid_lines", 1, 100]);
    assert.deepEqual(body.problems.at(-1), { line: 300, kind: "repeated", message: "与第 1 行相同（不区分大小写，忽略空格和短横线）" });
  }
});

test("credits filled in for the whole batch are checked against the limit by name", async () => {
  const message = async (credits?: number) => (await add({ text: "K7Q2-M9XR-TWPA", credits })).body.problems[0].message;
  assert.match(await message(100_001), /1 到 100000 .*统一填写的积分.*设置/);
  assert.equal(await message(), "没有写积分");
  assert.equal((await add({ text: "K7Q2-M9XR-TWPA,5", credits: 100_001 })).status, 201, "每行都写了自己的积分时用不到它");
});

test("one batch cannot be worth so much that the totals can no longer be added up", async () => {
  await saveSettings({ maxQuantity: 5_000, maxCreditsPerCode: 10_000_000 });
  const huge = await send(codesRoute.POST, admin, { method: "POST", body: { credits: 10_000_000, quantity: 5_000, maxUses: 100_000 } });
  assert.deepEqual([huge.status, huge.body.code, /1000000000/.test(huge.body.error)], [400, "too_many_credits", true]);
  assert.equal((await add({ text: "K7Q2-M9XR-TWPA,10000000", maxUses: 101 })).body.code, "too_many_credits");
  assert.equal((await send(codesRoute.POST, admin, { method: "POST", body: { credits: 10_000_000, quantity: 100 } })).status, 201);
  assert.equal((await list()).totals.credits, 1_000_000_000);
});

test("a code that was stopped and then deleted needs a yes before it is used again", async () => {
  await open();
  const text = "K7Q2-M9XR-TWPA,100\nQZPLMWXNVTRB,100\nHJ4K8N2P6R9TVX,100";
  await add({ text });
  await act({ action: "disable", ids: [(await find("K7Q2M9XRTWPA")).id], reason: "已给买家退款" });
  const batchId = (await find("K7Q2M9XRTWPA")).batchId;
  await act({ action: "disable", batchId });
  await act({ action: "delete", batchId });
  const again = await add({ text });
  assert.deepEqual([again.status, again.body.counts], [409, { reused: 1 }], "只是随批次停用、直接删除的可以放心重新添加");
  assert.match(again.body.problems[0].message, /停用过（已给买家退款）/);
  assert.equal((await add({ text, confirm: ["reused"] })).status, 201);
});

test("the same code cannot exist twice, however it is written, not even against generated ones", async () => {
  const { codes: [code] } = await generate();
  assert.equal((await add({ text: `${code.toLowerCase().replaceAll("-", " ")},5` })).body.problems[0].kind, "exists");
  assert.throws(() => run("INSERT INTO redeem_codes (id, code, display, batch_id, source, credits, max_uses, created_at) VALUES ('x', ?, 'x', 'x', 'manual', 1, 1, 'x')", normalizeCode(code) as string), /UNIQUE constraint/);
  // 删掉之后可以重新添加
  await act({ action: "delete", ids: [(await list()).codes[0].id] });
  assert.equal((await add({ text: `${code},5` })).status, 201);
});

// ---- 查看、停用、删除、导出 ----

test("admins can narrow the list by status, source, batch, buyer and the first characters of a code", async () => {
  await open();
  const first = await generate({ quantity: 6, credits: 10, prefix: "AAA" });
  const soon = await generate({ quantity: 1, credits: 20, expiresAt: new Date(Date.now() + 3_600_000).toISOString() });
  await add({ text: "K7Q2-M9XR-TWPA,1000" });
  await redeem(alice, first.codes[0]);
  await redeem(bob, first.codes[1]);
  await act({ action: "disable", ids: [(await list(`q=${first.codes[2]}`)).codes[0].id], reason: "买家退款" });
  run("UPDATE redeem_codes SET expires_at = '2026-01-01T00:00:00.000Z' WHERE batch_id = ?", soon.batchId);
  const count = async (query: string) => (await list(query)).total;
  assert.deepEqual([await count(""), await count("status=active"), await count("status=used"), await count("status=disabled"), await count("status=expired")], [8, 4, 2, 1, 1]);
  assert.deepEqual([await count("source=manual"), await count("source=generated"), await count("source=api"), await count(`batchId=${first.batchId}`), await count(`batchId=${first.batchId}&status=active`)], [1, 7, 0, 6, 3]);
  assert.deepEqual([await count("q=aaa"), await count("q=k7q2 m9"), await count(`q=${first.codes[0].toLowerCase()}`), await count("q=中文"), await count("q=%25"), await count(`userId=${bob}`)], [6, 1, 1, 0, 0, 1]);
  const { codes, totals } = await list(`batchId=${first.batchId}`);
  assert.deepEqual(totals, { codes: 6, credits: 60, redeemedCodes: 2, redeemedCredits: 20 });
  assert.deepEqual(codes.filter(({ status }) => status === "disabled").map(({ disableReason }) => disableReason), ["买家退款"]);
  const pages = [await list("page=1&pageSize=3"), await list("page=2&pageSize=3"), await list("page=3&pageSize=3")];
  assert.deepEqual([pages.map((page) => page.codes.length), new Set(pages.flatMap((page) => page.codes.map(({ id }) => id))).size], [[3, 3, 2], 8]);
  assert.equal(pages[0].codes[0].code, "K7Q2-M9XR-TWPA", "新的在前");
  for (const bad of ["status=open", "source=x", "page=0", "pageSize=101", "exported=maybe"]) assert.equal((await send(codesRoute.GET, admin, { url: `/?${bad}` })).status, 400, bad);
});

test("disabling, enabling and deleting skip what they do not apply to, and are recorded", async () => {
  await open();
  const { batchId, codes } = await generate({ quantity: 4, credits: 10 });
  await redeem(alice, codes[0]);
  const all = (await list()).codes;
  const used = all.find(({ status }) => status === "used")!;
  assert.deepEqual((await act({ action: "disable", batchId, reason: "发错价格" })).body, { changed: 3, skipped: 1 });
  assert.equal((await redeem(bob, codes[1])).body.code, "redeem_invalid");
  assert.deepEqual((await act({ action: "enable", batchId })).body, { changed: 3, skipped: 1 });
  assert.deepEqual((await act({ action: "delete", ids: [used.id] })).body, { changed: 0, skipped: 1 }, "兑换过的不能删除");
  assert.deepEqual((await act({ action: "delete", batchId })).body, { changed: 3, skipped: 1 });
  assert.equal((await list()).total, 1);
  const logs = (await send(logsRoute.GET, admin)).body.logs.filter(({ action }: { action: string }) => ["disabled", "enabled", "deleted"].includes(action));
  assert.deepEqual(logs.map((log: { action: string; credits: number; quantity: number; detail: string }) => [log.action, log.quantity, log.credits, log.detail]), [["deleted", 3, 30, ""], ["enabled", 3, 30, ""], ["disabled", 3, 30, "发错价格"]]);
  for (const bad of [{ action: "delete" }, { action: "delete", ids: [] }, { action: "delete", ids: ["a"], batchId }, { action: "wipe", batchId }]) assert.equal((await act(bad)).status, 400, JSON.stringify(bad));
  assert.deepEqual((await act({ action: "delete", batchId: "rdb_missing" })).body, { changed: 0, skipped: 0 });
  assert.equal((await send(codeRoute.GET, admin, { id: "rdc_missing" })).body.code, "code_not_found");
});

test("switching a whole batch back on leaves alone the codes that were stopped one by one", async () => {
  await open();
  const { batchId, codes } = await generate({ quantity: 3, credits: 10 });
  const refunded = (await list(`q=${codes[0]}`)).codes[0].id;
  await act({ action: "disable", ids: [refunded], reason: "已退款" });
  await act({ action: "disable", batchId, reason: "暂停销售" });
  assert.deepEqual((await act({ action: "enable", batchId })).body, { changed: 2, skipped: 1 });
  assert.deepEqual([(await redeem(alice, codes[0])).body.code, (await redeem(alice, codes[1])).status], ["redeem_invalid", 200]);
  assert.equal((await find(codes[0])).disableReason, "已退款");
  assert.deepEqual((await act({ action: "enable", ids: [refunded] })).body, { changed: 1, skipped: 0 }, "点名要恢复的可以");
  assert.equal((await redeem(alice, codes[0])).status, 200);
});

test("a code stopped on its own while its whole batch is stopped does not come back with the batch", async () => {
  await open();
  const { batchId, codes } = await generate({ quantity: 3, credits: 10 });
  const { id } = await find(codes[0]);
  await act({ action: "disable", batchId, reason: "暂停销售" });
  assert.equal((await find(codes[0])).disabledScope, "batch");
  assert.deepEqual((await act({ action: "disable", ids: [id], reason: "已退款" })).body, { changed: 1, skipped: 0 });
  assert.deepEqual((await act({ action: "disable", ids: [id], reason: "再来一次" })).body, { changed: 0, skipped: 1 });
  assert.deepEqual((await act({ action: "disable", batchId })).body, { changed: 0, skipped: 3 }, "再停用整批也不能把它变回随批次停用");
  assert.deepEqual((await act({ action: "enable", batchId })).body, { changed: 2, skipped: 1 });
  const stopped = await find(codes[0]);
  assert.deepEqual([stopped.status, stopped.disabledScope, stopped.disableReason, (await redeem(alice, codes[0])).body.code, (await redeem(alice, codes[1])).status], ["disabled", "single", "已退款", "redeem_invalid", 200]);
});

test("a voided code never works again, whatever is done to it afterwards", async () => {
  await open();
  const void_ = (ids: string[]) => act({ action: "void", ids, reason: "买家退款" });
  // 作废发生在各种时候：可用时、单独停用之后、整批停用期间
  for (const before of [[], [{ one: "disable" }], [{ all: "disable" }], [{ all: "disable" }, { one: "disable" }]] as Array<Array<{ one?: string; all?: string }>>) {
    const { batchId, codes } = await generate({ quantity: 2, credits: 10 });
    const { id } = await find(codes[0]);
    for (const { all, one } of before) await act(one ? { action: one, ids: [id], reason: "核实中" } : { action: all, batchId });
    assert.deepEqual((await void_([id])).body, { changed: 1, skipped: 0 }, JSON.stringify(before));
    assert.deepEqual((await void_([id])).body, { changed: 0, skipped: 1 }, "重复作废不再记录");
    for (const step of [{ action: "enable", ids: [id] }, { action: "disable", ids: [id] }, { action: "enable", ids: [id] }, { action: "disable", batchId }, { action: "enable", batchId }, { action: "delete", ids: [id] }, { action: "delete", batchId }]) await act(step);
    const kept = await find(codes[0]);
    assert.deepEqual([kept.status, kept.disableReason, kept.disabledScope, kept.voidedAt !== null], ["voided", "买家退款", null, true], "删除也要留下，否则重新添加同一个码就又能用");
    const again = await add({ text: `${codes[0]},10`, confirm: ["reused", "weak"] });
    assert.deepEqual([again.body.code, again.body.problems[0].message], ["invalid_lines", "这个码已经作废，不能再用，请换一个"]);
    assert.equal((await redeem(alice, codes[0])).body.code, "redeem_invalid");
  }
  assert.equal(balance(), 0);
  assert.deepEqual([(await list("status=voided")).total, (await list("status=disabled")).total], [4, 0]);
  // 用了几次的多次卡密也可以作废，已经到账的不受影响
  const { codes: [shared] } = await generate({ maxUses: 5, credits: 10 });
  await redeem(bob, shared);
  await void_([(await find(shared)).id]);
  assert.deepEqual([(await redeem(alice, shared)).body.code, (await redeem(bob, shared)).body.code, balance(bob)], ["redeem_invalid", "already_redeemed", 10]);
  assertBooks();
});

test("a very large batch is changed in steps, as one operation, while the site keeps answering", async () => {
  await open({ maxQuantity: 5_000 });
  const { batchId, codes } = await generate({ quantity: 4_500, credits: 2 });
  const victim = await find(codes[4_400]);
  await act({ action: "disable", ids: [victim.id], reason: "已退款" });
  // 处理期间，别的请求能插进来：最后几张此时还没有轮到
  const stopping = act({ action: "disable", batchId, reason: "暂停" });
  await new Promise((resolve) => setImmediate(resolve));
  const during = await redeem(alice, codes[4_499]);
  assert.deepEqual([during.status, (await stopping).body], [200, { changed: 4_498, skipped: 2 }]);
  const [log, ...others] = (await send(logsRoute.GET, admin, { url: "/?action=disabled" })).body.logs;
  assert.deepEqual([log.quantity, log.credits, log.batchId, log.detail, others.length], [4_498, 8_996, batchId, "暂停", 1], "只有一条记录，数目是全部的");
  assert.equal((await send(logRoute.GET, admin, { id: log.id, url: "/?page=45&pageSize=100" })).body.codes.length, 98);
  assert.deepEqual((await act({ action: "enable", batchId })).body, { changed: 4_498, skipped: 2 });
  assert.equal((await find(codes[4_400])).disableReason, "已退款");
  // 做到一半失去权限：停在那里，记录里是已经处理的数目
  const demoted = act({ action: "void", batchId });
  await new Promise((resolve) => setImmediate(resolve));
  run("UPDATE users SET role = 'member' WHERE id = ?", admin);
  assert.equal((await demoted).status, 403);
  const [{ n }] = rows("SELECT COUNT(*) AS n FROM redeem_codes WHERE voided_at IS NOT NULL");
  assert.ok(Number(n) > 0 && Number(n) < 4_499, String(n));
  assert.equal(rows("SELECT quantity AS n FROM redeem_logs WHERE action = 'voided'")[0].n, n);
  assertBooks();
});

test("it can always be found out which codes were stopped, restored or deleted, and why", async () => {
  await open();
  const { batchId, codes } = await generate({ quantity: 5, credits: 10 });
  const ids = await Promise.all(codes.map(async (code) => (await find(code)).id));
  await act({ action: "disable", ids: ids.slice(0, 2), reason: "已退款" });
  await act({ action: "enable", ids: ids.slice(0, 2), reason: "弄错了" });
  await act({ action: "delete", ids: ids.slice(0, 3), reason: "清理" });
  await act({ action: "delete", batchId });
  const logs = (await send(logsRoute.GET, admin)).body.logs.filter(({ action }: { action: string }) => action !== "generated" && action !== "settings");
  assert.deepEqual(logs.map((log: { action: string; batchId: string; detail: string; quantity: number }) => [log.action, log.quantity, log.batchId === batchId, log.detail]), [["deleted", 2, true, ""], ["deleted", 3, true, "清理"], ["enabled", 2, true, "弄错了"], ["disabled", 2, true, "已退款"]]);
  const touched = async (index: number, query = "") => (await send(logRoute.GET, admin, { id: logs[index].id, url: `/?${query}` })).body;
  assert.deepEqual((await touched(0)).codes.map(({ code }: { code: string }) => code), codes.slice(3), "整批删除的也逐张记下");
  assert.deepEqual((await touched(2)).codes, codes.slice(0, 2).map((code) => ({ code, batchId, credits: 10, previousStatus: "disabled", previousReason: "已退款" })));
  assert.deepEqual([(await touched(1, "page=2&pageSize=2")).codes.length, (await touched(1)).total], [1, 3]);
  assert.equal((await send(logRoute.GET, admin, { id: "rdl_missing" })).body.code, "log_not_found");
  // 买家拿着已经删除的卡密来问
  const gone = await list(`q=${codes[0].toLowerCase()}`);
  assert.deepEqual([gone.total, gone.history.map(({ action, actorEmail, detail, previousReason }) => [action, actorEmail, detail, previousReason])], [0, [["deleted", "admin@example.test", "清理", null], ["enabled", "admin@example.test", "弄错了", "已退款"], ["disabled", "admin@example.test", "已退款", null]]]);
  assert.deepEqual([(await list(`q=${codes[0].slice(0, 5)}`)).history, (await list(`q=${unknownCode()}`)).history], [[], []], "只有完整的卡密才去查");
  const { codes: [kept] } = await generate();
  await act({ action: "disable", ids: [(await find(kept)).id], reason: "核实" });
  assert.deepEqual((await send(codeRoute.GET, admin, { id: (await find(kept)).id })).body.history.map(({ action, detail }: { action: string; detail: string }) => [action, detail]), [["disabled", `${kept.slice(0, 4)}****${kept.slice(-4)}，核实`]]);
});

test("a complete code is never part of an address", async () => {
  const { codes: [code] } = await generate();
  const refused = await send(codesRoute.GET, admin, { url: `/?q=${code}` });
  assert.deepEqual([refused.status, refused.body.code], [400, "use_search"], "悄悄忽略的话会列出全部");
  const found = await send(searchRoute.POST, admin, { method: "POST", body: { q: code, status: "active", pageSize: 5 } });
  assert.deepEqual([found.body.total, found.body.codes[0].code, found.body.pageSize], [1, code, 5]);
});

test("a partly used code for many people can be stopped, but not deleted", async () => {
  await open();
  const { batchId, codes: [code] } = await generate({ maxUses: 10, credits: 5 });
  await redeem(alice, code);
  assert.deepEqual((await act({ action: "delete", batchId })).body, { changed: 0, skipped: 1 });
  await act({ action: "disable", batchId });
  assert.deepEqual([(await redeem(bob, code)).body.code, (await redeem(alice, code)).body.code], ["redeem_invalid", "already_redeemed"]);
  assert.deepEqual([balance(alice), balance(bob)], [5, 0]);
});

test("an export contains the codes and nothing else, and is remembered", async () => {
  await open();
  const { batchId, codes } = await generate({ quantity: 3, credits: 10, note: "=HYPERLINK(1)" });
  await add({ text: "k7q2-m9xr-twpa,1000", note: "备注" });
  await redeem(alice, codes[0]);
  const text = await exportFile({ format: "text", batchId });
  assert.deepEqual([text.status, text.text, text.headers.get("x-total-count")], [200, `${codes[1]}\n${codes[2]}\n`, "2"]);
  assert.match(text.headers.get("content-disposition") ?? "", /^attachment; filename="redeem-codes-\d{4}-\d\d-\d\d\.txt"$/);
  assert.deepEqual([text.headers.get("cache-control"), text.headers.get("content-type"), text.headers.get("x-content-type-options")], ["no-store", "text/plain; charset=utf-8", "nosniff"]);
  const csv = await exportFile({ format: "csv", status: "", exported: "" });
  assert.equal(csv.text, `\uFEFF卡密,积分,状态\r\nk7q2-m9xr-twpa,1000,可用\r\n${codes[0]},10,已用完\r\n${codes[1]},10,可用\r\n${codes[2]},10,可用\r\n`);
  assert.equal(csv.headers.get("content-type"), "text/csv; charset=utf-8");
  // 分得清哪些已经拿去卖了，免得同一张挂到两家店
  assert.deepEqual([(await list("exported=yes")).total, (await list("exported=no")).total], [4, 0]);
  await generate({ quantity: 2, credits: 10 });
  assert.deepEqual([(await list("exported=no")).total, (await exportFile({ format: "text", exported: "no" })).text.trim().split("\n").length], [2, 2]);
  const only = await find(codes[2]);
  assert.equal((await exportFile({ format: "text", ids: [only.id] })).text, `${codes[2]}\n`);
  const { logs } = (await send(logsRoute.GET, admin, { url: "/?action=exported" })).body;
  assert.deepEqual(logs.map((log: { credits: number; detail: string; quantity: number }) => [log.quantity, log.credits, log.detail]), [[1, 10, "文本"], [2, 20, "文本"], [4, 1030, "CSV"], [2, 20, "文本"]]);
  assert.deepEqual([(await exportFile({ format: "text", q: "ZZZZ" })).body.code, (await exportFile({ format: "xlsx" })).status], ["no_codes", 400]);
});

test("without asking for more, an export never contains a code that is already in someone's hands", async () => {
  await open();
  const { batchId, codes } = await generate({ quantity: 3, credits: 10 });
  await add({ text: "K7Q2-M9XR-TWPA,10", note: "已经在发卡网上" });
  await redeem(alice, codes[0]);
  assert.equal((await list("exported=no")).total, 3, "手动添加的原文本来就在外面");
  const first = await exportFile({ format: "text" });
  assert.equal(first.text, `${codes[1]}\n${codes[2]}\n`, "不含用过的和手动添加的");
  // 文件没有存下来，再点一次：说明原因，并且能重新取
  const second = await exportFile({ format: "text" });
  assert.deepEqual([second.status, second.body.code, /已经交出去过.*重新导出/.test(second.body.error)], [404, "no_codes", true]);
  assert.equal((await exportFile({ format: "text", batchId })).status, 404, "指定批次也一样");
  const exportId = first.headers.get("x-export-id") ?? "";
  for (let index = 0; index < 2; index += 1) {
    const again = await exportFile({ format: "text", exportId });
    assert.deepEqual([again.text, again.headers.get("x-export-id")], [first.text, exportId], "重新下载那一次，几次都行");
  }
  // 每一条导出记录都能重新下载，“重新下载”自己的那条也一样
  const { logs } = (await send(logsRoute.GET, admin, { url: "/?action=exported" })).body;
  assert.deepEqual(logs.map(({ detail }: { detail: string }) => detail), ["文本，重新下载", "文本，重新下载", "文本"]);
  for (const { id } of logs) {
    const again = await exportFile({ format: "text", exportId: id });
    assert.deepEqual([again.text, again.headers.get("x-export-id"), again.headers.get("x-skipped-count")], [first.text, exportId, "0"]);
  }
  assert.deepEqual(rows("SELECT COUNT(*) AS n, COUNT(DISTINCT export_id) AS exports FROM redeem_export_codes"), [{ n: 2, exports: 1 }], "重新下载不再另存一份");
  // 之后又单独复制过其中一张，那次导出仍然是完整的；同一时刻接口发出去的不会混进来
  await exportFile({ format: "text", ids: [(await find(codes[1])).id] });
  const { codes: [sold] } = await generate();
  run("UPDATE redeem_codes SET exported_at = (SELECT created_at FROM redeem_logs WHERE id = ?) WHERE code = ?", exportId, normalizeCode(sold) as string);
  assert.equal((await exportFile({ format: "text", exportId })).text, first.text);
  await redeem(bob, codes[1]);
  const rest = await exportFile({ format: "text", exportId });
  assert.deepEqual([rest.text, rest.headers.get("x-total-count"), rest.headers.get("x-skipped-count")], [`${codes[2]}\n`, "1", "1"], "期间已经用掉的不再给出，并说明少了几张");
  await act({ action: "delete", ids: [(await find(codes[2])).id] });
  const nothing = await exportFile({ format: "text", exportId });
  assert.deepEqual([nothing.status, nothing.body.code, /那次导出的都已经/.test(nothing.body.error)], [404, "no_codes", true]);
  assert.deepEqual([(await exportFile({ format: "text", exportId: "rdl_missing" })).body.code, (await exportFile({ format: "text", exportId: (await send(logsRoute.GET, admin, { url: "/?action=generated" })).body.logs[0].id })).body.code], ["log_not_found", "log_not_found"]);
  assert.equal((await exportFile({ format: "text", batchId, exported: "" })).status, 404);
  assert.equal((await exportFile({ format: "text", source: "manual", exported: "" })).text, "K7Q2-M9XR-TWPA\n");
});

test("only admins can manage codes, and an admin who was just demoted cannot", async () => {
  const routes: Array<[unknown, string, object]> = [
    [settingsRoute.GET, "GET", {}], [settingsRoute.PUT, "PUT", { body: { enabled: true } }], [codesRoute.GET, "GET", {}], [codesRoute.POST, "POST", { body: { credits: 1, quantity: 1 } }],
    [manualRoute.POST, "POST", { body: { text: "K7Q2-M9XR-TWPA,1" } }], [actionsRoute.POST, "POST", { body: { action: "disable", batchId: "x" } }], [exportRoute.POST, "POST", { body: { format: "text" } }],
    [searchRoute.POST, "POST", { body: {} }], [codeRoute.GET, "GET", { id: "x" }], [logRoute.GET, "GET", { id: "x" }], [batchesRoute.GET, "GET", {}], [logsRoute.GET, "GET", {}], [callsRoute.GET, "GET", {}], [keysRoute.GET, "GET", {}],
    [keysRoute.POST, "POST", { body: { name: "x", dailyCredits: 1, maxCreditsPerCall: 1, currentPassword: password } }], [keyRoute.PATCH, "PATCH", { id: "x", body: { enabled: false } }], [keyRoute.DELETE, "DELETE", { id: "x" }],
  ];
  for (const [handler, method, options] of routes) {
    assert.deepEqual([(await send(handler, null, { method, ...options })).status, (await send(handler, alice, { method, ...options })).status], [401, 403], `${method} ${JSON.stringify(options)}`);
  }
  assert.equal((await send(redeemRoute.GET, null)).status, 401);
  assert.equal((await send(redeemRoute.POST, null, { method: "POST", body: { code: "x" } })).status, 401);
  assert.deepEqual([(await readSettings()).enabled, (await list()).total], [false, 0]);
  // 其他网站借管理员的登录发来的请求
  const session = createUserSession(admin).token;
  assert.equal((await send(codesRoute.POST, admin, { method: "POST", body: { credits: 1, quantity: 1 }, session, headers: { origin: "https://evil.example", "sec-fetch-site": "cross-site" } })).status, 403);
});

// ---- 几万张卡密 ----

test("with fifty thousand codes everything still goes through an index", async () => {
  await open();
  // 直接写库，不经过接口
  const day = (index: number) => new Date(Date.UTC(2026, 0, 1) + index * 60_000).toISOString();
  db.atomic((database) => {
    for (let batch = 0; batch < 100; batch += 1) {
      insertBatch(database, { source: batch % 2 ? "generated" : "api", note: "", maxUses: 1, expiresAt: batch % 10 ? null : day(0), actor: { id: admin, name: "a", email: null }, now: day(batch) }, Array.from({ length: 500 }, () => ({ credits: 10 })));
    }
  });
  const [{ batch_id: batchId, code }] = rows("SELECT batch_id, code FROM redeem_codes ORDER BY rowid LIMIT 1 OFFSET 25700") as Array<{ batch_id: string; code: string }>;
  run("UPDATE redeem_codes SET used_count = 1 WHERE rowid % 3 = 0");
  const database = db.getDb();
  const plans: string[] = [];
  const { prepare } = database;
  database.prepare = function (sql: string) {
    if (/redeem_codes/.test(sql) && /^\s*(SELECT|UPDATE|DELETE)/.test(sql)) plans.push(...prepare.call(this, `EXPLAIN QUERY PLAN ${sql}`).all(...Array.from({ length: (sql.match(/\?/g) ?? []).length }, () => "1")).map((row) => String(row.detail)));
    return prepare.call(this, sql);
  };
  const now = new Date().toISOString();
  const filters: Array<[CodeFilter, string]> = [
    [{ now }, "SCAN c USING INDEX idx_redeem_codes_created"],
    [{ status: "active", now }, "SEARCH c USING INDEX idx_redeem_codes_state"], [{ status: "used", now }, "SEARCH c USING INDEX idx_redeem_codes_state"], [{ status: "expired", now }, "SEARCH c USING INDEX idx_redeem_codes_state"],
    [{ source: "api", now }, "SEARCH c USING INDEX idx_redeem_codes_source"], [{ batchId, now }, "SEARCH c USING INDEX idx_redeem_codes_batch"], [{ batchId, status: "active", now }, "SEARCH c USING INDEX idx_redeem_codes_"], [{ keyId: "k", now }, "SEARCH c USING INDEX idx_redeem_codes_key"],
    [{ prefix: code.slice(0, 6), now }, "SEARCH c USING INDEX sqlite_autoindex_redeem_codes_2 (code>? AND code<?)"], [{ ids: ["a", "b"], now }, "SEARCH c USING INDEX sqlite_autoindex_redeem_codes_1 (id=?)"], [{ userId: alice, now }, "SEARCH redeem_redemptions USING INDEX idx_redeem_redemptions_user"],
  ];
  for (const [filter, expected] of filters) {
    plans.length = 0;
    listCodes(database, filter, { page: 3, pageSize: 20 });
    assert.ok(plans.some((detail) => detail.startsWith(expected)), `${JSON.stringify(filter)}\n${plans.join("\n")}`);
    // 只有结果本来就很少的几种才允许先找出来再排序
    if (!filter.prefix && !filter.ids && !filter.userId) assert.ok(!plans.includes("USE TEMP B-TREE FOR ORDER BY") || plans.indexOf("USE TEMP B-TREE FOR ORDER BY") > plans.findIndex((detail) => detail.startsWith("SCAN p")), `${JSON.stringify(filter)}\n${plans.join("\n")}`);
  }
  // 整个站都用同一个前缀时，不能逐张去读
  assert.deepEqual([isBroadPrefix(database, code.slice(0, 6)), isBroadPrefix(database, "")], [false, true]);
  plans.length = 0;
  const broad = { prefix: "", isBroadPrefix: true, now };
  listCodes(database, { ...broad, prefix: "2" }, { page: 1, pageSize: 20 });
  sumCodes(database, { ...broad, prefix: "2" });
  assert.ok(plans.every((detail) => !/sqlite_autoindex_redeem_codes_2/.test(detail)), plans.join("\n"));
  const startedAt = performance.now();
  sumCodes(database, { now });
  assert.ok(performance.now() - startedAt < 2_000, "全部合计");
  plans.length = 0;
  run("UPDATE redeem_codes SET used_count = 0 WHERE code = ?", code);
  assert.equal(redeemCode(alice, code).credits, 10);
  assert.ok(plans.length > 0 && plans.every((detail) => /SEARCH .* USING INDEX/.test(detail)), plans.join("\n"));
  database.prepare = prepare;
});
