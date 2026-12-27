// 自助充值的完整流程：下单、通知、到账、查单、设置和异常记录。线下核实、作废和跳回见 recharge-confirm.node.ts。
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { ServerResponse } from "node:http";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as adminResolveRoute from "../app/api/admin/recharge/events/[id]/resolve/route";
import * as adminEventsRoute from "../app/api/admin/recharge/events/route";
import * as adminConfirmRoute from "../app/api/admin/recharge/orders/[orderNo]/confirm/route";
import * as adminReviewRoute from "../app/api/admin/recharge/orders/[orderNo]/review/route";
import * as adminVoidRoute from "../app/api/admin/recharge/orders/[orderNo]/void/route";
import * as adminCheckRoute from "../app/api/admin/recharge/orders/[orderNo]/check/route";
import * as adminOrdersRoute from "../app/api/admin/recharge/orders/route";
import * as adminChangesRoute from "../app/api/admin/recharge/settings/changes/route";
import * as adminSettingsRoute from "../app/api/admin/recharge/settings/route";
import * as adminCreditsRoute from "../app/api/admin/users/[id]/credits/route";
import * as notifyRoute from "../app/api/pay/notify/route";
import * as optionsRoute from "../app/api/recharge/options/route";
import * as checkRoute from "../app/api/recharge/orders/[orderNo]/check/route";
import * as orderRoute from "../app/api/recharge/orders/[orderNo]/route";
import * as ordersRoute from "../app/api/recharge/orders/route";
import * as siteSettingsRoute from "../app/api/site-settings/route";
import { createUserSession } from "../lib/auth";
import { appConfig } from "../lib/config";
import * as db from "../lib/db";
import { runMaintenance } from "../lib/maintenance";
import { orderLimits } from "../lib/recharge";
import { queryLimits } from "../lib/recharge-check";
import { cleanupRechargeOrders, keepUnpaidPerUser } from "../lib/recharge-cleanup";
import { settlePayment } from "../lib/recharge-settle";
import type { RechargeEvent, RechargeOrder } from "../lib/recharge-types";
import type { MoneyPlan } from "./fixtures/money-worker";
import { defaultKey, defaultPid } from "../scripts/mock-epay-gateway.mjs";
import {
  admin, adminCheck, age, alice, balance, bob, check, configure, create, dayMs, events, gatewayUrl, listen, mock, openOrder, otherKey, outputs, password,
  passwordHash, payAgain, readOrder, run, saveSettings, send, siteUrl, switchMerchant, topups, workspace,
} from "./fixtures/recharge-harness";

/** 在独立的进程里运行 fixtures 里的脚本，返回它的输出 */
function runWorker(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", path.join(__dirname, "fixtures", file), ...args]);
    let output = "";
    let errors = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (errors += chunk));
    child.on("exit", (code) => (code === 0 ? resolve(output.trim()) : reject(new Error(errors))));
  });
}

test("order, notice, balance: the money arrives once and can be traced", async () => {
  await configure();
  const { order, remote } = await openOrder();
  assert.deepEqual([order.amount, order.credits, order.payTypeLabel, order.status, order.paidAt], ["10.00", 1000, "支付宝", "pending", null]);
  assert.match(order.orderNo, /^\d{32}$/);
  // 地址来自配置而不是请求的 Host；标题里没有用户信息
  assert.deepEqual([remote.notifyUrl, remote.returnUrl, remote.money, remote.name], [`${siteUrl}/api/pay/notify`, `${siteUrl}/api/pay/return`, "10.00", "积分充值 10.00 元"]);
  assert.equal(balance(), 0);

  assert.equal(mock.noticeParams(remote).money, "10", "真实平台会去掉末尾的 0");
  assert.deepEqual(await mock.notify(remote), { status: 200, text: "success", accepted: true });
  assert.equal(balance(), 1000);
  const paid = (await readOrder(alice, order.orderNo)).body.order;
  assert.deepEqual([paid.status, paid.tradeNo, paid.payUrl], ["paid", remote.tradeNo, null]);

  const [entry, ...others] = topups();
  assert.equal(others.length, 0);
  assert.deepEqual([entry.credits, entry.balanceDelta, entry.allowanceDelta, entry.balanceAfter, entry.rechargeOrderNo, entry.actorName], [1000, 1000, 0, 1000, order.orderNo, null]);
  assert.ok(entry.note.startsWith("自助充值 ¥10.00（支付宝）") && entry.note.includes(order.orderNo) && entry.note.includes(remote.tradeNo));
  assert.deepEqual(await events(), []);
});

test("repeated notices, form posts and the return page never credit twice", async () => {
  await configure();
  const { order, remote } = await openOrder();
  for (const method of ["GET", "POST", "GET"] as const) {
    assert.equal((await mock.notify(remote, { method })).text, "success");
  }
  const back = await fetch(mock.returnUrl(remote), { redirect: "manual" });
  assert.deepEqual([back.status, back.headers.get("location")], [303, `/recharge?order=${order.orderNo}`]);
  assert.equal((await check(alice, order.orderNo)).body.result, "paid");
  assert.deepEqual([balance(), topups().length], [1000, 1]);
});

// SQLite 的调用是同步的，同一个进程里的通知其实一个接一个处理。真正的并发见下面几个多进程的测试
test("notices, the return page and queries arriving one after another credit once, and all are acknowledged", async () => {
  await configure();
  const { order, remote } = await openOrder();
  remote.status = 1;
  const [notices, back, checks] = await Promise.all([
    Promise.all(Array.from({ length: 20 }, (_, index) => mock.notify(remote, { method: index % 2 ? "POST" : "GET" }))),
    Promise.all(Array.from({ length: 5 }, () => fetch(mock.returnUrl(remote), { redirect: "manual" }))),
    Promise.all([check(alice, order.orderNo), adminCheck(admin, order.orderNo)]),
  ]);
  assert.ok(notices.every((notice) => notice.status === 200 && notice.text === "success"));
  assert.ok(back.every((response) => response.status === 303));
  assert.deepEqual(checks.map(({ body }) => body.result), ["paid", "paid"]);
  assert.deepEqual([balance(), topups().length], [1000, 1]);
  assert.deepEqual(await events(), []);
});

test("separate processes handling the same notices at the same moment credit once", async () => {
  await configure();
  const orders = [await openOrder(), await openOrder(alice, "20.00"), await openOrder(bob, "30.00")];
  for (const { remote } of orders) remote.status = 1;
  const queries = orders.map(({ remote }) => new URLSearchParams(mock.signed(mock.noticeParams(remote))).toString());
  db.closeDb();
  const startAt = Date.now() + 2_500;
  const results = await Promise.all(Array.from({ length: 4 }, () => runWorker("settle-worker.ts", [appConfig.databasePath, String(startAt), ...queries, ...queries])));
  assert.deepEqual(results, Array.from({ length: 4 }, () => JSON.stringify(Array.from({ length: 6 }, () => true))));
  assert.deepEqual([balance(alice), topups(alice).length, balance(bob), topups(bob).length], [3000, 2, 3000, 1]);
});

test("several processes mixing everything that touches money keep the books balanced", async () => {
  await configure({ gatewayUrl: "http://pay.example.com" }); // 不能查单：跳回直接入账，线下核实走担保
  for (const userId of [alice, bob]) db.adjustUserBalance({ userId, amount: 500, note: "x", actorId: admin });
  const orders = [];
  for (let index = 0; index < 100; index += 1) {
    const { orderNo } = (await create(index % 2 ? alice : bob)).body.order;
    const sign = (tradeNo: string) =>
      new URLSearchParams(mock.signed({ pid: defaultPid, out_trade_no: orderNo, trade_no: tradeNo, type: "alipay", name: "x", money: "10", trade_status: "TRADE_SUCCESS" })).toString();
    orders.push({ orderNo, good: sign(`G${index}`), second: sign(`S${index}`), forged: `${sign(`F${index}`)}0` });
    age(orderNo, index % 4 < 2 ? 366 : 1); // 一半的订单随时可能被清理
  }
  const plan: MoneyPlan = { admin, sessionToken: createUserSession(admin).token, password, users: [alice, bob], orders };
  const planFile = path.join(workspace, "plan.json");
  writeFileSync(planFile, JSON.stringify(plan));
  db.closeDb();
  const startAt = Date.now() + 3_000;
  const results = await Promise.all(
    Array.from({ length: 5 }, (_, index) =>
      runWorker("money-worker.ts", [appConfig.databasePath, String(startAt), planFile, String(1_000 + index * 77), "250"]),
    ),
  );
  const done = results.map((line) => JSON.parse(line) as Record<string, number>);
  for (const action of ["notice true", "vouched", "voided", "adjusted", "completed", "refused"]) {
    assert.ok(done.some((counts) => counts[action] > 0), `没有执行到 ${action}`);
  }
  const rows = (sql: string) => db.getDb().prepare(sql).all().map((row) => ({ ...row }));
  assert.deepEqual(rows("SELECT u.id FROM users u WHERE credit_balance <> (SELECT COALESCE(SUM(balance_delta), 0) FROM credit_ledger l WHERE l.user_id = u.id)"), [], "余额等于流水之和");
  assert.deepEqual(rows("SELECT id FROM users WHERE credit_balance < 0"), []);
  const credited = "SELECT COUNT(*) FROM credit_ledger l WHERE l.recharge_order_no = o.order_no AND l.user_id = o.user_id AND l.balance_delta = o.credits AND l.type = 'topup'";
  assert.deepEqual(rows(`SELECT order_no, status, voided_at FROM recharge_orders o WHERE (status = 'paid') <> ((${credited}) = 1)`), [], "已付订单与流水一一对应");
  assert.deepEqual(rows("SELECT recharge_order_no FROM credit_ledger WHERE recharge_order_no IS NOT NULL AND recharge_order_no NOT IN (SELECT order_no FROM recharge_orders WHERE status = 'paid' AND voided_at IS NULL)"), []);
});

test("while the database is busy the platform is told to try again, and the resent notice is credited", async () => {
  await configure();
  const { order, remote } = await openOrder();
  const writer = new DatabaseSync(appConfig.databasePath);
  writer.exec("BEGIN IMMEDIATE");
  db.getDb().exec("PRAGMA busy_timeout = 0");
  try {
    assert.deepEqual(await mock.notify(remote), { status: 500, text: "fail", accepted: false });
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
  assert.deepEqual([balance(), (await readOrder(alice, order.orderNo)).body.order.status], [0, "pending"]);
  assert.equal((await mock.notify(remote)).text, "success");
  assert.equal(balance(), 1000);
});

test("a disabled user is still credited", async () => {
  await configure();
  const { remote } = await openOrder();
  db.updateUser(alice, { status: "disabled" });
  assert.equal((await mock.notify(remote)).text, "success");
  assert.deepEqual([balance(), await events()], [1000, []]);
});

test("a payment settled by another process between the first look and the write is noticed", async () => {
  await configure();
  const { remote } = await openOrder();
  const settle = (tradeNo: string) => settlePayment({ merchantId: defaultPid, orderNo: remote.orderNo, tradeNo, money: "10", tradeStatus: "TRADE_SUCCESS" }, "notify");
  const accepted = await beforeNextWrite(() => assert.equal(settle("FIRST"), true), async () => settle("SECOND"));
  assert.equal(accepted, true);
  assert.deepEqual([balance(), (await events()).map(({ reason }) => reason)], [1000, ["duplicate_payment"]]);
});

test("the ledger itself refuses a second credit for the same order", async () => {
  await configure();
  const { order, remote } = await openOrder();
  await mock.notify(remote);
  // 即使订单状态被意外改回待支付，唯一索引也会让整个事务回滚
  db.getDb().prepare("UPDATE recharge_orders SET status = 'pending' WHERE order_no = ?").run(order.orderNo);
  assert.deepEqual(await mock.notify(remote), { status: 500, text: "fail", accepted: false });
  assert.deepEqual([balance(), topups().length, (await readOrder(alice, order.orderNo)).body.order.status], [1000, 1, "pending"]);
});

for (const [title, money, credited] of [
  ["one fen less", "9.99", false],
  ["one fen more", "10.01", false],
  ["much less", "0.01", false],
  ["much more", "1000", false],
  ["more decimals than a fen", "10.001", false],
  ["not a number", "abc", false],
  ["negative", "-10", false],
  ["missing", "", false],
  ["same value written as 10", "10", true],
  ["same value written as 10.0", "10.0", true],
  ["same value written as 10.00", "10.00", true],
] as const) {
  test(`amount in the notice: ${title}`, async () => {
    await configure();
    const { remote } = await openOrder();
    const notice = await mock.notify(remote, { params: { money } });
    assert.deepEqual(notice, credited ? { status: 200, text: "success", accepted: true } : { status: 400, text: "fail", accepted: false });
    assert.equal(balance(), credited ? 1000 : 0);
    assert.deepEqual((await events()).map(({ reason, verified }) => [reason, verified]), credited ? [] : [["amount_mismatch", true]]);
  });
}

test("1.10 and 1.1 are the same amount", async () => {
  await configure();
  for (const money of ["1.1", "1.10"]) {
    const { remote } = await openOrder(alice, "1.10");
    assert.equal((await mock.notify(remote, { params: { money } })).text, "success");
  }
  assert.equal(balance(), 220);
});

test("notices that fail any check are refused identically, recorded, and never credited", async () => {
  await configure();
  const { order, remote } = await openOrder();
  const refused = { status: 400, text: "fail", accepted: false };
  assert.deepEqual(await mock.notify(remote, { params: { pid: "9999" } }), refused);
  assert.deepEqual(await mock.notify(remote, { params: { trade_status: "TRADE_CLOSED" } }), refused);
  assert.deepEqual(await mock.notify(remote, { params: { trade_status: "" } }), refused);
  assert.deepEqual(await mock.notify(remote, { params: { out_trade_no: "1".repeat(32) } }), refused);
  assert.deepEqual(await mock.notify(remote, { key: "a-guessed-key-0123456789" }), refused);
  assert.deepEqual(await mock.notify(remote, { sign: "0".repeat(32) }), refused);
  assert.deepEqual(await mock.notify(remote, { sign: "" }), refused);
  assert.deepEqual(await mock.notify(remote, { params: { money: "0.01" }, method: "POST" }), refused);
  await mock.notify(remote, { params: { pid: "9999" } });
  for (const handler of [notifyRoute.GET, notifyRoute.POST]) {
    const empty = await send(handler, null, handler === notifyRoute.POST ? { method: "POST", raw: "" } : {});
    assert.deepEqual([empty.status, empty.body], [400, "fail"]);
  }
  assert.deepEqual([balance(), (await readOrder(alice, order.orderNo)).body.order.status], [0, "pending"]);

  const recorded = await events();
  assert.deepEqual(
    recorded.map(({ category, reason, verified }) => [category, verified, reason]).sort(),
    // 伪造的三次都针对同一笔真实订单，合并为一条；有交易号而没有状态的来自平台，与状态不是成功的一样记录
    [["action", false, "order_bad_signature"], ["action", true, "amount_mismatch"], ["action", true, "merchant_mismatch"], ["action", true, "order_not_found"], ["info", true, "not_success"], ["info", true, "not_success"]].sort(),
  );
  assert.ok(recorded.every(({ count }) => count === 1), "一分钟内重复的只算一次");
  // 之后真正的通知仍然有效。到账后，验签失败的那条不再有意义，否则管理员会以为密钥填错了；平台签过名的保留
  assert.equal((await mock.notify(remote)).text, "success");
  assert.equal(balance(), 1000);
  assert.deepEqual((await events("category=action")).map(({ reason }) => reason).sort(), ["amount_mismatch", "merchant_mismatch", "order_not_found"]);
  assert.equal((await send(adminSettingsRoute.GET, admin)).body.settings.recentSignatureFailures, 0);
});

test("a forged return address shows nothing but the order's own state", async () => {
  await configure();
  const { order, remote } = await openOrder();
  const forged = new URL(mock.returnUrl(remote));
  forged.searchParams.set("sign", "f".repeat(32));
  const response = await fetch(forged, { redirect: "manual" });
  assert.deepEqual([response.status, response.headers.get("location"), await response.text()], [303, `/recharge?order=${order.orderNo}`, ""]);
  assert.deepEqual([balance(), (await readOrder(alice, order.orderNo)).body.order.status], [0, "pending"]);
  for (const query of ["", "?out_trade_no=//evil.example", "?out_trade_no=1&x=%0d%0aSet-Cookie:a=b"]) {
    const back = await fetch(`${siteUrl}/api/pay/return${query}`, { redirect: "manual" });
    assert.deepEqual([back.status, back.headers.get("location")], [303, "/recharge?returned=1"], "界面要能区分刚从平台回来和自己打开充值页");
  }
});

test("flooding the public endpoint with forged notices cannot fill the database or hide real problems", async () => {
  await configure();
  const { remote } = await openOrder();
  await mock.notify(remote, { params: { money: "1" } });
  for (let index = 0; index < 200; index += 1) {
    await send(notifyRoute.GET, null, { url: `/api/pay/notify?out_trade_no=${index}&money=${"9".repeat(5_000)}&sign=${"0".repeat(32)}` });
  }
  const { count, longest } = db.getDb().prepare("SELECT COUNT(*) AS count, MAX(length(amount)) AS longest FROM recharge_events").get() as { count: number; longest: number };
  assert.ok(count <= 61 && longest <= 64, `${count} ${longest}`);
  assert.deepEqual((await events("category=action")).map(({ reason }) => reason), ["amount_mismatch"]);
  assert.equal((await events())[0].reason, "amount_mismatch", "平台签名过的异常排在最前");
  // 任何人都能发来的过大请求不写日志，否则真正的故障会被淹没
  outputs.length = 0;
  const huge = await send(notifyRoute.POST, null, { method: "POST", raw: `a=${"x".repeat(20_000)}` });
  assert.deepEqual([huge.status, huge.body, outputs], [413, "fail", ["fail"]]);
});

test("an expired order is still credited when the platform confirms the payment later", async () => {
  await configure();
  const { order, remote } = await openOrder();
  const past = new Date(Date.now() - 86_400_000).toISOString();
  db.getDb().prepare("UPDATE recharge_orders SET created_at = ?, expires_at = ? WHERE order_no = ?").run(past, past, order.orderNo);
  const expired = (await readOrder(alice, order.orderNo)).body.order;
  assert.deepEqual([expired.status, expired.payUrl], ["expired", null]);
  assert.equal((await mock.notify(remote)).text, "success");
  assert.deepEqual([balance(), (await readOrder(alice, order.orderNo)).body.order.status], [1000, "paid"]);
});

test("payments still arrive after recharge is switched off, but nothing new can be ordered", async () => {
  await configure();
  const { order, remote } = await openOrder();
  await saveSettings({ enabled: false });
  assert.equal((await create(alice)).body.code, "recharge_disabled");
  assert.equal((await mock.notify(remote)).text, "success");
  assert.equal(balance(), 1000);
  // 下过单的用户仍能看到自己的记录；没有下过单的人只得到“未开启”
  assert.equal((await readOrder(alice, order.orderNo)).body.order.status, "paid");
  assert.equal((await send(ordersRoute.GET, bob)).body.code, "recharge_disabled");
});

test("an order keeps the ratio it was created with", async () => {
  await configure();
  const { order, remote } = await openOrder();
  // 相当于下单时 1 元 = 120 积分，之后比例改成了现在的 100
  db.getDb().prepare("UPDATE recharge_orders SET credits = 1200, credits_per_yuan = 120 WHERE order_no = ?").run(order.orderNo);
  await mock.notify(remote);
  assert.deepEqual([balance(), topups()[0].credits], [1200, 1200]);
});

test("changing the title, limits or methods does not affect orders already placed", async () => {
  await configure();
  const { order, remote } = await openOrder();
  await saveSettings({ titleTemplate: "{site} {credits}{unit}", minAmount: "50", maxAmount: "60", presets: ["50"], methods: [{ type: "wxpay", label: "微信", enabled: true }] });
  const again = (await readOrder(alice, order.orderNo)).body.order;
  assert.equal(again.payUrl, order.payUrl, "继续付款的地址与下单时相同");
  assert.match(await (await fetch(again.payUrl)).text(), /模拟收银台/);
  assert.equal((await mock.notify(remote)).text, "success");
  assert.equal(balance(), 1000);
});

test("checking an order asks the platform and credits a confirmed payment", async () => {
  await configure();
  const { order, remote } = await openOrder();
  const first = await check(alice, order.orderNo);
  assert.deepEqual([first.status, first.body.result, first.body.order.status], [200, "unpaid", "pending"]);
  assert.equal((await check(alice, order.orderNo)).body.result, "throttled");
  remote.status = 1; // 付款了，但通知丢失
  const settled = await adminCheck(admin, order.orderNo);
  assert.deepEqual([settled.body.result, settled.body.order.paidVia, settled.body.order.userEmail], ["paid", "admin", "alice@example.test"]);
  assert.deepEqual([balance(), topups().length], [1000, 1]);
  // 迟到的通知不会再加一次
  assert.equal((await mock.notify(remote)).text, "success");
  assert.deepEqual([balance(), topups().length], [1000, 1]);
  assert.equal(mock.requests.filter(({ path: route }) => route === "/api.php").length, 2);
});

test("a user can recover a lost notice", async () => {
  await configure();
  const { order, remote } = await openOrder();
  remote.status = 1;
  const { body } = await check(alice, order.orderNo);
  assert.deepEqual([body.result, body.order.status, balance()], ["paid", "paid", 1000]);
});

test("query answers that do not match the order are never credited", async () => {
  await configure();
  const { order, remote } = await openOrder();
  const answer = { code: 1, msg: "succ", trade_no: "T", out_trade_no: order.orderNo, pid: Number(defaultPid), money: "10.00", status: 1 };
  const ask = async (query: unknown) => {
    mock.setControl({ query });
    const { body } = await adminCheck(admin, order.orderNo);
    return [body.result, balance()];
  };
  assert.deepEqual(await ask({ ...answer, money: "9.99" }), ["mismatch", 0]);
  assert.deepEqual(await ask({ ...answer, pid: 9999 }), ["mismatch", 0]);
  assert.deepEqual(await ask({ ...answer, out_trade_no: "2".repeat(32) }), ["unavailable", 0]);
  assert.deepEqual(await ask({ ...answer, status: 0 }), ["unpaid", 0]);
  assert.deepEqual(await ask({ ...answer, status: 2 }), ["abnormal", 0]); // 已退款
  assert.deepEqual(await ask({ ...answer, code: 0 }), ["unavailable", 0]);
  assert.deepEqual(await ask({ code: -1, msg: "订单号不存在" }), ["unpaid", 0]);
  assert.deepEqual(await ask([]), ["unavailable", 0]);
  // 平台把密钥写进错误信息时也不会原样转给浏览器
  assert.deepEqual(await ask({ code: -3, msg: `商户密钥错误 ${defaultKey}` }), ["unavailable", 0]);
  assert.deepEqual((await events()).map(({ reason }) => reason).sort(), ["amount_mismatch", "merchant_mismatch"]);
  assert.deepEqual(await ask({ ...answer, trade_no: remote.tradeNo, money: "10", status: "1", code: "1" }), ["paid", 1000]);
});

test("a gateway that redirects, fails or answers garbage is reported without leaking the key", async () => {
  let reached = 0;
  const target = await listen(createServer((_, response) => { reached += 1; response.end("{}"); }));
  let reply: (response: ServerResponse) => void = (response) => response.end();
  const broken = await listen(createServer((_, response) => reply(response)));
  await configure({ gatewayUrl: broken });
  const order = (await create(alice)).body.order as RechargeOrder;
  const message = async (next: typeof reply) => {
    reply = next;
    const { body } = await adminCheck(admin, order.orderNo);
    assert.equal(body.result, "unavailable");
    return body.message as string;
  };
  assert.match(await message((response) => response.writeHead(302, { Location: `${target}/internal` }).end()), /跳转/);
  assert.equal(reached, 0, "不能跟随跳转");
  assert.match(await message((response) => response.writeHead(500).end("boom")), /HTTP 500/);
  assert.match(await message((response) => response.end("<html>")), /不是 JSON/);
  assert.match(await message((response) => response.end("x".repeat(200_000))), /无法连接/);
  assert.match(await message((response) => response.destroy()), /无法连接/);
  // 普通用户看不到具体原因
  run("DELETE FROM recharge_queries");
  assert.equal((await check(alice, order.orderNo)).body.message, "暂时联系不上支付平台，请稍后再试。如果已经付过，请不要再次付款");
  assert.equal(balance(), 0);
});

test("the key is never sent over plain http across the public internet", async () => {
  const settings = await configure({ gatewayUrl: "http://pay.example.com" });
  assert.match(settings.warnings.join(), /不是 https/);
  const order = (await create(alice)).body.order as RechargeOrder;
  const { body } = await adminCheck(admin, order.orderNo);
  assert.deepEqual([body.result, /没有主动查询/.test(body.message)], ["unavailable", true]);
});

test("while recharge is off, user endpoints say so and reveal nothing", async () => {
  const disabled = { error: "充值未开启", code: "recharge_disabled" };
  for (const prepare of [async () => undefined, () => saveSettings({ enabled: false, gatewayUrl, merchantId: defaultPid, merchantKey: defaultKey })]) {
    await prepare();
    assert.deepEqual((await send(optionsRoute.GET, alice)).body, { enabled: false });
    assert.equal((await send(siteSettingsRoute.GET, null)).body.settings.rechargeEnabled, false);
    for (const result of [await create(alice), await send(ordersRoute.GET, alice), await readOrder(alice, "1".repeat(32)), await check(alice, "1".repeat(32))]) {
      assert.deepEqual([result.status, result.body], [403, disabled]);
    }
  }
  // 从未配置过商户时，用空密钥签名的通知也不能通过，而且不留记录
  db.getDb().exec("DELETE FROM app_settings WHERE key LIKE 'recharge_%'");
  const params = mock.signed({ pid: "", out_trade_no: "1".repeat(32), money: "10", trade_status: "TRADE_SUCCESS" }, "");
  const notice = await send(notifyRoute.GET, null, { url: `/api/pay/notify?${new URLSearchParams(params)}` });
  assert.deepEqual([notice.status, notice.body, (await events()).length], [400, "fail", 0]);
  await configure();
  assert.equal((await send(siteSettingsRoute.GET, null)).body.settings.rechargeEnabled, true);
  appConfig.appBaseUrl = ""; // 站点地址丢失时无法生成通知地址，等同于未开启
  assert.deepEqual((await send(optionsRoute.GET, alice)).body, { enabled: false });
});

test("everything except the platform callbacks requires a login, and admin pages an admin", async () => {
  await configure();
  const { order } = await openOrder();
  const params = { orderNo: order.orderNo };
  const userRoutes: Array<[unknown, object]> = [
    [optionsRoute.GET, {}], [ordersRoute.GET, {}], [ordersRoute.POST, { method: "POST", body: { amount: "10", payType: "alipay" } }],
    [orderRoute.GET, { params }], [checkRoute.POST, { method: "POST", params }],
  ];
  const adminRoutes: Array<[unknown, object]> = [
    [adminSettingsRoute.GET, {}], [adminSettingsRoute.PUT, { method: "PUT", body: { enabled: false } }], [adminOrdersRoute.GET, {}],
    [adminEventsRoute.GET, {}], [adminCheckRoute.POST, { method: "POST", params }], [adminChangesRoute.GET, {}],
    [adminConfirmRoute.POST, { method: "POST", params, body: { tradeNo: "T", merchantOrderNo: order.orderNo } }],
    [adminVoidRoute.POST, { method: "POST", params, body: { reason: "x" } }], [adminReviewRoute.POST, { method: "POST", params, body: { result: "received" } }],
    [adminResolveRoute.POST, { method: "POST", params: { id: "x" } }],
  ];
  for (const [handler, options] of [...userRoutes, ...adminRoutes]) {
    assert.equal((await send(handler, null, options)).status, 401);
  }
  for (const [handler, options] of adminRoutes) {
    assert.equal((await send(handler, alice, options)).status, 403);
  }
  assert.equal((await send(optionsRoute.GET, alice)).body.enabled, true, "被拒绝的请求没有改动设置");
  assert.equal((await readOrder(alice, order.orderNo)).body.order.status, "pending");
});

test("users only see their own orders", async () => {
  await configure();
  const { order, remote } = await openOrder(alice);
  await openOrder(bob, "20");
  remote.status = 1;
  const missing = { error: "订单不存在", code: "order_not_found" };
  for (const result of [await readOrder(bob, order.orderNo), await check(bob, order.orderNo), await readOrder(bob, "1".repeat(32))]) {
    assert.deepEqual([result.status, result.body], [404, missing]);
  }
  assert.equal(balance(alice), 0, "别人不能触发核对");
  const { body } = await send(ordersRoute.GET, bob);
  assert.deepEqual([body.total, body.orders.map((item: RechargeOrder) => item.amount)], [1, ["20.00"]]);
  assert.ok(!JSON.stringify(body).includes("userId"));
});

test("invalid amounts and methods are refused before an order exists", async () => {
  await configure();
  for (const amount of ["0", "0.99", "2000.01", "-10", "1.001", "10.100", "abc", "", "1e2", "９", "10元", "NaN", "1".repeat(30), 10, null, ["10"], { fen: 1000 }]) {
    const { body, status } = await create(alice, amount);
    assert.equal(status, 400, String(JSON.stringify(amount)));
    assert.ok(typeof body.error === "string" && body.error.length > 0);
  }
  for (const payType of ["", "qqpay", "ALIPAY", "alipay&money=1", "x".repeat(50)]) {
    assert.equal((await create(alice, "10", payType)).status, 400, payType);
  }
  assert.equal((await send(ordersRoute.POST, alice, { method: "POST", body: { amount: "10", payType: "alipay", credits: 999_999 } })).status, 400, "不能自带积分数");
  for (const body of [{}, { payType: "alipay" }, { amount: "10" }, [], null]) {
    assert.equal((await send(ordersRoute.POST, alice, { method: "POST", body })).status, 400, JSON.stringify(body));
  }
  assert.equal((await send(ordersRoute.POST, alice, { method: "POST", raw: "{" })).status, 400);
  assert.equal(db.getDb().prepare("SELECT COUNT(*) AS count FROM recharge_orders").get()?.count, 0);
  for (const amount of ["1", "2000", "2000.00", "12.34"]) {
    assert.equal((await create(bob, amount)).status, 201, amount);
  }
});

test("orders are limited per minute, per hour and by how many are unpaid", async () => {
  await configure();
  const age = (minutes: number, paid: boolean) => {
    const created = new Date(Date.now() - minutes * 60_000).toISOString();
    db.getDb().prepare("UPDATE recharge_orders SET created_at = ?, status = ? WHERE user_id = ?").run(created, paid ? "paid" : "pending", alice);
  };
  const place = async (count: number) => {
    for (let index = 0; index < count; index += 1) assert.equal((await create(alice)).status, 201);
  };
  await place(orderLimits.perMinute);
  let refused = await create(alice);
  assert.deepEqual([refused.status, refused.body.code], [429, "rate_limited"]);
  assert.equal((await create(bob)).status, 201, "不影响其他用户");
  age(2, false);
  refused = await create(alice);
  assert.deepEqual([refused.status, refused.body.code], [429, "too_many_pending"]);
  age(2, true);
  for (let placed = orderLimits.perMinute; placed < orderLimits.perHour; placed += orderLimits.perMinute) {
    await place(orderLimits.perMinute);
    age(2, true);
  }
  assert.equal((await create(alice)).body.code, "rate_limited");
  age(61, true);
  assert.equal((await create(alice)).status, 201);
});

test("the merchant key is write-only", async () => {
  const initial = (await send(adminSettingsRoute.GET, admin)).body.settings;
  assert.deepEqual([initial.enabled, initial.merchantKeyConfigured, initial.presets, initial.minAmount, initial.maxAmount], [false, false, ["10.00", "30.00", "50.00", "100.00"], "1.00", "2000.00"]);
  const incomplete = await saveSettings({ enabled: true });
  assert.equal(incomplete.status, 400);
  assert.match(incomplete.body.error, /网关地址、商户号、商户密钥/);

  const saved = await configure();
  assert.deepEqual([saved.merchantKeyConfigured, saved.notifyUrl, saved.missing], [true, `${siteUrl}/api/pay/notify`, []]);
  assert.ok(!Object.keys(saved).includes("merchantKey"));
  for (const merchantKey of ["", null, undefined]) {
    assert.equal((await saveSettings({ merchantKey, minAmount: "2" })).body.settings.merchantKeyConfigured, true);
  }
  assert.equal(db.getRechargeSettings().merchantKey, defaultKey, "留空表示不修改");
  // 改网关地址必须重新填写密钥，否则可以把查单引到自己的服务器来套取密钥
  const moved = await saveSettings({ gatewayUrl: "https://evil.example" });
  assert.deepEqual([moved.status, db.getRechargeSettings().gatewayUrl], [400, gatewayUrl]);
  assert.equal((await saveSettings({ gatewayUrl: `${gatewayUrl}/`, minAmount: "1" })).status, 200, "同一个地址的不同写法不算修改");
  // 引擎的 JSON 错误会引用一小段原文，里面可能有密钥的片段，因此只返回固定的文字
  const broken = await send(adminSettingsRoute.PUT, admin, { method: "PUT", raw: `{"merchantKey":${defaultKey}}` });
  assert.deepEqual([broken.status, broken.body], [400, { error: "请求内容不是有效的 JSON" }]);
  assert.equal((await saveSettings({ merchantKey: `${defaultKey} 有空格` })).status, 400);
});

test("invalid settings are refused as a whole", async () => {
  await configure();
  const before = JSON.stringify(db.getRechargeSettings());
  const method = { type: "alipay", label: "支付宝", enabled: true };
  for (const settings of [
    { gatewayUrl: "ftp://a.test", merchantKey: "k".repeat(32) }, { gatewayUrl: "https://a.test/?x=1", merchantKey: "k".repeat(32) }, { gatewayUrl: "" , merchantKey: "k".repeat(32) },
    { merchantId: "10&01" }, { merchantId: "" }, { methods: [] }, { methods: [method, method] }, { methods: [{ ...method, enabled: false }] }, { methods: [{ ...method, type: "a&b" }] },
    { presets: ["0"] }, { presets: ["1.005"] }, { presets: ["5000"] }, { minAmount: "100" }, { minAmount: "300", maxAmount: "200", presets: [] }, { maxAmount: "1000000" },
    { titleTemplate: "" }, { titleTemplate: "{email} 充值" }, { signType: "RSA" }, { unknown: 1 },
  ]) {
    assert.equal((await saveSettings(settings)).status, 400, JSON.stringify(settings));
    assert.equal(JSON.stringify(db.getRechargeSettings()), before);
  }
  const { body } = await saveSettings({ presets: ["100", "5", "5.00"], minAmount: "5", methods: [{ ...method, label: "支付宝扫码" }] });
  assert.deepEqual(body.settings.presets, ["5.00", "100.00"]);
  const options = (await send(optionsRoute.GET, alice)).body;
  assert.deepEqual(options, {
    enabled: true, methods: [{ type: "alipay", label: "支付宝扫码" }], presets: [{ amount: "5.00", credits: 500 }, { amount: "100.00", credits: 10_000 }],
    minAmount: "5.00", maxAmount: "2000.00", creditsPerYuan: 100, expiresInMinutes: 30,
  });
});

test("admins can filter all orders and see what was paid", async () => {
  await configure();
  const paid = await openOrder(alice, "10");
  const old = await openOrder(alice, "20");
  await openOrder(bob, "30");
  await mock.notify(paid.remote);
  db.getDb().prepare("UPDATE recharge_orders SET created_at = '2026-01-02T00:00:00.000Z', expires_at = '2026-01-02T00:30:00.000Z' WHERE order_no = ?").run(old.order.orderNo);
  const list = async (query: string) => {
    const { body, status } = await send(adminOrdersRoute.GET, admin, { url: `/?${query}` });
    return status === 200 ? [body.total, body.orders.map((order: RechargeOrder) => order.amount), body.paid] : status;
  };
  const none = { count: 0, amount: "0.00", credits: 0 };
  const one = { count: 1, amount: "10.00", credits: 1000 };
  assert.deepEqual(await list(""), [3, ["30.00", "10.00", "20.00"], one]);
  assert.deepEqual(await list("status=paid"), [1, ["10.00"], one]);
  assert.deepEqual(await list("status=pending"), [1, ["30.00"], none]);
  assert.deepEqual(await list("status=expired"), [1, ["20.00"], none]);
  assert.deepEqual(await list(`userId=${bob}`), [1, ["30.00"], none]);
  assert.deepEqual(await list("q=ALICE@"), [2, ["10.00", "20.00"], one]);
  assert.deepEqual(await list(`q=${paid.remote.tradeNo}`), [1, ["10.00"], one]);
  assert.deepEqual(await list("q=%25"), [0, [], none]);
  assert.deepEqual(await list(`to=${encodeURIComponent("2026-02-01T00:00:00+08:00")}`), [1, ["20.00"], none]);
  assert.deepEqual(await list("from=2026-02-01T00:00:00Z&page=2&pageSize=1"), [2, ["10.00"], one]);
  assert.equal(await list("from=yesterday"), 400);
  assert.equal(await list("status=refunded"), 400);
});

test("times that look right but do not exist are refused, not a server fault", async () => {
  await configure();
  const { order } = await openOrder();
  const list = (query: string) => send(adminOrdersRoute.GET, admin, { url: `/?${query}` });
  for (const time of ["2026-12-24T00:00:00%2B99:99", "2026-02-31T00:00:00Z", "yesterday", "2026-12-24"]) {
    const { body, status } = await list(`from=${time}`);
    assert.deepEqual([status, /ISO 格式/.test(body.error)], [400, true], time);
  }
  assert.deepEqual((await list("from=2026-01-01T00:00:00%2B08:00&to=")).body.orders.map(({ orderNo }: RechargeOrder) => orderNo), [order.orderNo]);
});

test("paying the same order twice is credited once and flagged for a refund", async () => {
  await configure();
  const { remote } = await openOrder();
  await mock.notify(remote);
  assert.equal((await payAgain(remote, "ANOTHER-PAYMENT")).text, "success");
  assert.equal(balance(), 1000);
  assert.deepEqual((await events()).map(({ category, otherTradeNo, reason, tradeNo, userEmail, verified }) => [category, reason, verified, userEmail, tradeNo, otherTradeNo]), [["action", "duplicate_payment", true, "alice@example.test", "ANOTHER-PAYMENT", remote.tradeNo]]);
});

test("a payment for a deleted account is reported instead of disappearing", async () => {
  await configure();
  const { remote } = await openOrder();
  db.deleteUser(alice);
  assert.equal((await mock.notify(remote)).text, "fail");
  assert.deepEqual((await events()).map(({ reason }) => reason), ["user_missing"]);
  const { body } = await send(adminOrdersRoute.GET, admin);
  assert.deepEqual([body.orders[0].status, body.orders[0].userName], ["pending", null]);
});

test("after refunding on the platform, an admin deducts the credits with the existing adjustment", async () => {
  await configure();
  const { order, remote } = await openOrder();
  await mock.notify(remote);
  const adjust = (amount: number) => send(adminCreditsRoute.POST, admin, { method: "POST", params: { id: alice }, body: { amount, note: `退款 ${order.orderNo}` } });
  assert.equal((await adjust(-1001)).status, 400, "不能扣成负数");
  assert.equal((await adjust(-1000)).body.funds.balance, 0);
  // 退款后重发的旧通知不会再次入账
  assert.equal((await mock.notify(remote)).text, "success");
  assert.equal(balance(), 0);
});

test("running out of credits points to recharge only while it is open", async () => {
  const task = () =>
    db.createGenerationTask({
      userId: alice, mode: "text_to_image", prompt: "p", negativePrompt: null, size: "auto", quantity: 1, creditsPerImage: 5, creditsSurcharge: 0,
      templateId: null, sourceImageId: null, referenceStrength: 0.6, styleStrength: 0.7,
    });
  assert.throws(task, { status: 402, publicCode: "insufficient_funds", message: /请联系管理员充值或调整额度$/ });
  await configure();
  assert.throws(task, { status: 402, publicCode: "insufficient_funds", message: /余额 0。请充值后再试$/ });
  const { remote } = await openOrder();
  await mock.notify(remote);
  assert.equal(task().credits_charged, 5);
  assert.deepEqual([balance(), db.getUserFunds(alice).allowanceUsed], [995, 0], "充值进的是余额，不是月度额度");
});

test("upgrading an existing database keeps every row and can run again", async () => {
  db.adjustUserBalance({ userId: alice, amount: 980, note: "充值", actorId: admin });
  db.setAppSetting("usd_cny_rate", "6.8");
  const read = () => ({ ledger: topups(), funds: db.getUserFunds(alice), rate: db.getAppSetting("usd_cny_rate"), users: db.countUsers() });
  const before = read();
  db.closeDb();
  const raw = new DatabaseSync(appConfig.databasePath);
  raw.exec(`
    DROP INDEX idx_credit_ledger_recharge; DROP TABLE recharge_orders; DROP TABLE recharge_events; DROP TABLE recharge_queries; DROP TABLE recharge_setting_changes;
    ALTER TABLE credit_ledger DROP COLUMN recharge_order_no; ALTER TABLE users DROP COLUMN admin_since;
  `);
  raw.close();
  for (const attempt of ["升级", "再次启动"]) {
    assert.deepEqual(read(), before, attempt);
    assert.deepEqual((await send(optionsRoute.GET, alice)).body, { enabled: false }, attempt);
    db.closeDb();
  }
  await configure();
  const { remote } = await openOrder();
  await mock.notify(remote);
  assert.equal(balance(), 1980);
});

// ---- 更换收款账户 ----

test("after switching merchants, an old order is never reported as unpaid and the new gateway is not asked", async () => {
  await configure();
  const { order, remote } = await openOrder();
  remote.status = 1; // 已在原平台付款
  const { next, settings } = await switchMerchant();
  assert.equal(settings.previousAccountOrders, 1);
  assert.match(settings.warnings.join(), /1 笔未付款的订单属于更换前的收款账户/);

  const byAdmin = (await adminCheck(admin, order.orderNo)).body;
  assert.deepEqual([byAdmin.result, byAdmin.order.previousAccount, byAdmin.order.gatewayUrl, byAdmin.order.merchantId], ["merchant_changed", true, gatewayUrl, defaultPid]);
  assert.match(byAdmin.message, /更换前的收款账户.*不能确认是否付款.*原支付平台/);
  const byUser = (await check(alice, order.orderNo)).body;
  assert.equal(byUser.result, "merchant_changed");
  assert.match(byUser.message, /更换过收款账户.*管理员/);
  assert.equal(byUser.order.payUrl, null, "不能再用新商户的签名去付旧订单");
  assert.equal(next.requests.length, 0);

  const list = async (query: string) => (await send(adminOrdersRoute.GET, admin, { url: `/?${query}` })).body.orders.map((item: RechargeOrder) => item.orderNo);
  const fresh = (await create(bob)).body.order.orderNo;
  assert.deepEqual(await list("account=previous&status=unpaid"), [order.orderNo]);
  assert.deepEqual(await list("status=unpaid"), [fresh, order.orderNo]);
});

test("a late notice from the previous merchant is singled out, not credited and not acknowledged", async () => {
  await configure();
  const { order, remote } = await openOrder();
  await switchMerchant();
  assert.deepEqual(await mock.notify(remote), { status: 400, text: "fail", accepted: false });
  assert.equal(balance(), 0);
  assert.deepEqual((await events("category=action")).map(({ orderNo, reason, userEmail, verified }) => [reason, verified, orderNo, userEmail]), [["merchant_changed", false, order.orderNo, "alice@example.test"]]);
  // 清空商户号之后也一样能看到
  await saveSettings({ enabled: false, merchantId: "" });
  const other = await create(bob);
  assert.equal(other.body.code, "recharge_disabled");
  run("DELETE FROM recharge_events");
  await mock.notify(remote);
  assert.deepEqual((await events()).map(({ reason }) => reason), ["merchant_changed"]);
});

test("the new merchant's signature cannot credit an order made for the previous one", async () => {
  await configure();
  const { order, remote } = await openOrder();
  const { next } = await switchMerchant();
  const params = next.signed({ ...mock.noticeParams(remote), pid: "2002" });
  const result = await send(notifyRoute.GET, null, { url: `/api/pay/notify?${new URLSearchParams(params)}` });
  assert.deepEqual([result.body, balance(), (await readOrder(alice, order.orderNo)).body.order.status], ["fail", 0, "pending"]);
  assert.deepEqual((await events()).map(({ reason, verified }) => [reason, verified]), [["merchant_mismatch", true]]);
});

test("two platforms may hand out the same merchant number: an unpaid answer from the new one is not trusted", async () => {
  await configure();
  const { order } = await openOrder();
  const { next } = await switchMerchant(defaultPid);
  const { body } = await adminCheck(admin, order.orderNo);
  assert.equal(body.result, "merchant_changed");
  assert.equal(next.requests.length, 1, "可能只是同一个平台换了域名，因此仍然查询");
  // 如果确实是同一个平台，确认付款的答复可以入账
  next.setControl({ query: { code: 1, status: 1, out_trade_no: order.orderNo, pid: Number(defaultPid), money: "10", trade_no: "T1" } });
  assert.equal((await adminCheck(admin, order.orderNo)).body.result, "paid");
  assert.equal(balance(), 1000);
});

test("changing only the key warns about orders that may still be signed with the old one", async () => {
  await configure();
  await openOrder();
  const { settings } = (await saveSettings({ merchantKey: otherKey })).body;
  assert.match(settings.warnings.join(), /1 笔订单还没有付款。请确认支付平台使用的也是新密钥/);
  assert.equal(settings.previousAccountOrders, 0);
});

// ---- 查单的限制 ----

test("a user cannot make the site flood the gateway", async () => {
  await configure();
  const orders: string[] = [];
  for (let index = 0; index < 12; index += 1) {
    const { orderNo } = (await create(index % 2 ? alice : bob)).body.order;
    orders.push(orderNo);
    age(orderNo, 1);
  }
  let active = 0;
  let peak = 0;
  let hits = 0;
  const slow = await listen(createServer((_, response) => {
    hits += 1;
    active += 1;
    peak = Math.max(peak, active);
    setTimeout(() => { active -= 1; response.end('{"code":-1,"msg":"订单号不存在"}'); }, 150);
  }));
  await saveSettings({ gatewayUrl: slow, merchantKey: defaultKey });
  run("UPDATE recharge_orders SET gateway_url = ?", slow);

  const together = await Promise.all(orders.map((orderNo, index) => check(index % 2 ? alice : bob, orderNo)));
  assert.equal(peak, queryLimits.user.concurrent);
  assert.equal(together.filter(({ body }) => body.result === "throttled").length, orders.length - queryLimits.user.concurrent);
  // 名额用完后会释放；每个用户每分钟的次数有上限，重试多少次都一样
  for (let round = 0; round < 4; round += 1) {
    for (const [index, orderNo] of orders.entries()) await check(index % 2 ? alice : bob, orderNo);
  }
  assert.equal(hits, queryLimits.user.perUserPerMinute * 2);
  // 不影响管理员
  assert.equal((await adminCheck(admin, orders[0])).body.result, "unpaid");
});

test("the gateway limit is shared by all processes, leaves room for the admin, and recovers after a crash", async () => {
  await configure();
  const { order } = await openOrder();
  // 其他进程正在查询
  const occupy = (count: number, startedAt: string) => {
    for (let index = 0; index < count; index += 1) {
      run("INSERT INTO recharge_queries (id, user_id, order_no, started_at) VALUES (?, 'someone', 'x', ?)", `q${index}-${startedAt}`, startedAt);
    }
  };
  occupy(queryLimits.user.concurrent, new Date().toISOString());
  assert.equal((await check(alice, order.orderNo)).body.result, "throttled");
  assert.equal((await adminCheck(admin, order.orderNo)).body.result, "unpaid");
  run("INSERT INTO recharge_queries (id, user_id, order_no, started_at) VALUES ('last', 'someone', 'x', ?)", new Date().toISOString());
  assert.equal((await adminCheck(admin, order.orderNo)).body.result, "throttled");
  // 进程崩溃时没有释放的名额会过期
  run("DELETE FROM recharge_queries");
  occupy(20, new Date(Date.now() - 20_000).toISOString());
  assert.equal((await check(alice, order.orderNo)).body.result, "unpaid");
});

test("users can check orders from the last three days; older ones are for the admin", async () => {
  await configure();
  const { order, remote } = await openOrder();
  remote.status = 1;
  age(order.orderNo, 3.01);
  const { body } = await check(alice, order.orderNo);
  assert.deepEqual([body.result, /超过 3 天.*管理员/.test(body.message), balance()], ["too_old", true, 0]);
  assert.equal(mock.requests.filter(({ path: route }) => route === "/api.php").length, 0);
  assert.equal((await adminCheck(admin, order.orderNo)).body.result, "paid");
  assert.equal(balance(), 1000);
});

test("unpaid orders are kept for a year, paid ones and those with open problems forever", async () => {
  await configure();
  const place = async (days: number) => {
    const opened = await openOrder(bob);
    return { ...opened, setAge: () => age(opened.order.orderNo, days) };
  };
  const [stale, recent, paid, disputed] = [await place(365.1), await place(364.9), await place(400), await place(400)];
  await mock.notify(paid.remote);
  await mock.notify(disputed.remote, { params: { money: "1" } });
  for (const item of [stale, recent, paid, disputed]) item.setAge();
  assert.equal(cleanupRechargeOrders(), 1);
  assert.equal(cleanupRechargeOrders(), 0);
  const left = db.getDb().prepare("SELECT order_no FROM recharge_orders").all().map((row) => row.order_no);
  assert.deepEqual(left.sort(), [recent, paid, disputed].map(({ order }) => order.orderNo).sort());
  // 清理之前迟到的通知仍然入账；清理之后不会入账，但管理员能看到
  assert.equal((await mock.notify(recent.remote)).text, "success");
  assert.equal((await mock.notify(stale.remote)).text, "fail");
  assert.deepEqual((await events("category=action")).map(({ reason, verified }) => [reason, verified])[0], ["order_not_found", true]);
});

// ---- 异常记录 ----

test("only a crowd of old unpaid orders is thinned out, and never one that had a problem", async () => {
  await configure({ merchantKey: otherKey }); // 密钥填错期间有人付了款
  const { order } = (await create(alice)).body;
  const params = mock.signed({ pid: defaultPid, trade_no: "T1", out_trade_no: order.orderNo, type: "alipay", name: "x", money: "10", trade_status: "TRADE_SUCCESS" });
  await send(notifyRoute.GET, null, { url: `/api/pay/notify?${new URLSearchParams(params)}` });
  await saveSettings({ merchantKey: defaultKey });
  // 管理员改对了密钥，把记录标为已处理，但忘了逐笔重新核对
  const [event] = await events("category=action");
  await send(adminResolveRoute.POST, admin, { method: "POST", params: { id: event.id }, raw: "" });
  const fill = (userId: string, prefix: string, count: number, days: number) =>
    run(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ${count})
      INSERT INTO recharge_orders (order_no, user_id, amount_fen, credits, credits_per_yuan, pay_type, pay_type_label, title, merchant_id, gateway_url, created_at, expires_at)
      SELECT ? || i, ?, 100, 100, 100, 'alipay', 'a', 't', 'm', 'g', strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-${days} days', '+' || i || ' seconds'), '2026-01-01' FROM n`, prefix, userId);
  fill(alice, "old", keepUnpaidPerUser + 30, 31);
  fill(alice, "new", 50, 29);
  fill(bob, "bob", 20, 31);
  age(order.orderNo, 40);
  assert.equal(cleanupRechargeOrders(), 30);
  const count = (pattern: string) => db.getDb().prepare("SELECT COUNT(*) AS n FROM recharge_orders WHERE order_no LIKE ?").get(pattern)?.n;
  assert.deepEqual([count("old%"), count("new%"), count("bob%"), count("old1"), count("old230")], [200, 50, 20, 0, 1], "删掉的是最早的");
  // 那笔真的付过款的订单还在，第 40 天仍能核对到账
  mock.setControl({ query: { code: 1, status: 1, out_trade_no: order.orderNo, pid: defaultPid, money: "10", trade_no: "T1" } });
  assert.deepEqual([(await adminCheck(admin, order.orderNo)).body.result, balance()], ["paid", 1000]);
});

test("sending one's own payment link to the notice address leaves no trace", async () => {
  // Next 会把网址里（包括参数中）的 127.0.0.1 改写成 localhost 而破坏签名，因此这里用域名，与正式环境一致
  appConfig.appBaseUrl = "https://shop.example.test";
  await configure();
  const { order } = await openOrder();
  const link = new URL(order.payUrl!);
  for (const url of [link.search, `${link.search}&trade_status=&trade_no=`]) {
    const { body } = await send(notifyRoute.GET, null, { url: `/api/pay/notify${url}` });
    assert.equal(body, "fail");
  }
  assert.deepEqual([balance(), (await events()).length], [0, 0]);
});

test("a signed notice that lacks one field came from the platform: no number is fine, no state is recorded", async () => {
  await configure();
  const { order, remote } = await openOrder();
  assert.equal((await mock.notify(remote, { params: { trade_status: "" } })).text, "fail");
  assert.deepEqual([balance(), (await events()).map(({ category, reason, verified }) => [category, reason, verified])], [0, [["info", "not_success", true]]]);
  for (let index = 0; index < 2; index += 1) {
    assert.equal((await mock.notify(remote, { params: { trade_no: "" } })).text, "success");
  }
  assert.deepEqual([balance(), topups().length, (await readOrder(alice, order.orderNo)).body.order.tradeNo], [1000, 1, remote.tradeNo], "编号来自查单");
  // 之后带交易号的通知不当成第二笔付款
  assert.equal((await mock.notify(remote)).text, "success");
  assert.deepEqual([(await readOrder(alice, order.orderNo)).body.order.tradeNo, (await events("category=action")).length], [remote.tradeNo, 0]);
});

test("a form post may leave the parameters in the address, but the two are never merged", async () => {
  await configure();
  const { remote } = await openOrder();
  remote.status = 1;
  const good = new URLSearchParams(mock.signed(mock.noticeParams(remote))).toString();
  const post = (query: string, raw: string, type = "application/x-www-form-urlencoded") =>
    send(notifyRoute.POST, null, { method: "POST", url: `/api/pay/notify${query}`, raw, headers: { "content-type": type } });
  // 正文里有签名就只看正文；地址里多出来的参数不参与，也不能补齐正文
  assert.equal((await post(`?${good}`, `sign=${"0".repeat(32)}`)).body, "fail");
  assert.equal((await post(`?${good.replace(/&sign=.*/, "")}`, `sign=${new URLSearchParams(good).get("sign")}`)).body, "fail");
  assert.equal(balance(), 0);
  run("DELETE FROM recharge_events");
  // 认不出的正文只留下格式和长度。与其他伪造通知共用每分钟的限额，前面的测试可能已经用完，因此把时钟拨到下一分钟
  const { now } = Date;
  Date.now = () => now() + 61_000;
  const text = JSON.stringify(Object.fromEntries(new URLSearchParams(good)));
  assert.deepEqual([(await post("", text, "application/json")).status, (await post("", text, "application/json")).status], [400, 400]);
  const [event, ...others] = await events();
  assert.deepEqual([event.category, event.reason, event.verified, event.detail, others.length], ["info", "unrecognized_body", false, `application/json，${Buffer.byteLength(text)} 字节`, 0]);
  Date.now = now;
  assert.ok(!JSON.stringify(event).includes(remote.orderNo));
  assert.equal((await post(`?${good}`, "")).body, "success");
  assert.equal(balance(), 1000);
});

test("a full disk is reported for what it is, with the order number and without the key", async () => {
  await configure();
  const { order, remote } = await openOrder();
  outputs.length = 0;
  const pages = Number(db.getDb().prepare("PRAGMA page_count").get()?.page_count);
  db.getDb().exec(`PRAGMA max_page_count = ${pages}`);
  // 填满剩余空间
  assert.throws(() => { for (;;) run("INSERT INTO app_settings (key, value, updated_at) VALUES (hex(randomblob(8)), ?, '')", "x".repeat(500)); }, /full/);
  run("DELETE FROM app_settings WHERE key = (SELECT key FROM app_settings WHERE length(key) = 16 LIMIT 1)");
  assert.throws(() => { for (;;) run("INSERT INTO app_settings (key, value, updated_at) VALUES (hex(randomblob(8)), ?, '')", "x"); }, /full/);
  assert.throws(() => db.atomic((database) => {
    for (;;) database.prepare("INSERT INTO app_settings (key, value, updated_at) VALUES (hex(randomblob(8)), ?, '')").run("x".repeat(3_000));
  }), /database or disk is full/, "不能被回滚的错误盖掉");
  run("CREATE TRIGGER filler BEFORE INSERT ON credit_ledger BEGIN INSERT INTO app_settings (key, value, updated_at) VALUES (hex(randomblob(8)), hex(randomblob(200000)), ''); END");
  assert.deepEqual(await mock.notify(remote), { status: 500, text: "fail", accepted: false });
  const [line] = outputs.filter((text) => text.startsWith("recharge notice failed"));
  assert.match(line, /ERR_SQLITE_ERROR 13 database or disk is full/);
  assert.ok(line.endsWith(`; order ${order.orderNo}`) && !line.includes("sign="));
  // 查单入账时出错，用户只看到 500，服务器上也要有痕迹
  remote.status = 1;
  outputs.length = 0;
  assert.equal((await check(alice, order.orderNo)).status, 500);
  assert.ok(outputs.some((text) => /^request failed: .*disk is full/.test(text)));
  db.getDb().exec("PRAGMA max_page_count = 1000000");
  run("DROP TRIGGER filler");
  assert.equal((await mock.notify(remote)).text, "success");
  assert.deepEqual([balance(), topups().length], [1000, 1]);
});

test("problems that need an admin stay on top however much noise others make", async () => {
  await configure();
  const { remote } = await openOrder();
  await mock.notify(remote);
  await payAgain(remote);
  run("UPDATE recharge_events SET last_seen_at = '2026-01-01T00:00:00.000Z'"); // 比所有噪音都早
  // 很多小号，各自对自己的订单伪造通知
  for (let index = 0; index < 8; index += 1) {
    const { id } = db.createUser({ email: `sock${index}@example.test`, name: "s", passwordHash, role: "member", groupId: null, monthlyQuota: 0 });
    for (let placed = 0; placed < 5; placed += 1) {
      const mine = await openOrder(id);
      for (let attempt = 0; attempt < 3; attempt += 1) await mock.notify(mine.remote, { sign: "0".repeat(32), params: { trade_no: `${attempt}` } });
      run("UPDATE recharge_orders SET created_at = '2026-01-01T00:00:00.000Z', expires_at = '2026-01-01T00:30:00.000Z' WHERE order_no = ?", mine.order.orderNo);
    }
    // 同一个账号最多留下 5 条
    const extra = await openOrder(id);
    await mock.notify(extra.remote, { sign: "0".repeat(32) });
  }
  run("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 3000) INSERT INTO recharge_events (id, fingerprint, category, reason, source, verified, order_no, trade_no, amount, merchant_id, trade_status, first_seen_at, last_seen_at) SELECT 'x' || i, 'x' || i, 'info', 'bad_signature', 'notify', 0, '', '', '', '', '', '2026-12-31', '2026-12-31' FROM n");
  await mock.notify(remote, { params: { trade_status: "TRADE_CLOSED" } }); // 触发清理

  const first = (await events("pageSize=5"))[0];
  assert.deepEqual([first.reason, first.verified, first.category], ["duplicate_payment", true, "action"]);
  const counts = db.getDb().prepare("SELECT category, verified, COUNT(*) AS n FROM recharge_events GROUP BY 1, 2 ORDER BY 1, 2").all().map((row) => ({ ...row }));
  assert.deepEqual(counts, [{ category: "action", verified: 0, n: 40 }, { category: "action", verified: 1, n: 1 }, { category: "info", verified: 0, n: 500 }]);
  const page = (await send(adminEventsRoute.GET, admin, { url: "/?category=info&pageSize=1" })).body;
  assert.deepEqual([page.total, page.actionTotal], [500, 41]);
});

test("taking turns with many orders neither writes on every request nor pushes out other users' records", async () => {
  await configure();
  const forge = (orderNo: string) => send(notifyRoute.GET, null, { url: `/api/pay/notify?out_trade_no=${orderNo}&sign=${"0".repeat(32)}` });
  const mine: string[] = [];
  for (let index = 0; index < 7; index += 1) {
    const { orderNo } = (await create(alice)).body.order;
    mine.push(orderNo);
    age(orderNo, 1);
  }
  const changes = () => Number(db.getDb().prepare("SELECT total_changes() AS n").get()?.n);
  const before = changes();
  for (let round = 0; round < 20; round += 1) for (const orderNo of mine) await forge(orderNo);
  assert.ok(changes() - before <= 10, `写入 ${changes() - before} 行`);

  // 400 个账号各 5 条、都比 bob 的新，再来一个账号的 5 条：先淘汰每个人较旧的，bob 唯一的线索还在
  const { orderNo } = (await create(bob)).body.order;
  await forge(orderNo);
  run("UPDATE recharge_events SET last_seen_at = '2026-01-01T00:00:00.000Z' WHERE order_no = ?", orderNo);
  run(`WITH RECURSIVE n(i) AS (SELECT 0 UNION ALL SELECT i + 1 FROM n WHERE i < 1999)
    INSERT INTO recharge_events (id, fingerprint, category, reason, source, verified, user_id, order_no, trade_no, amount, merchant_id, trade_status, first_seen_at, last_seen_at)
    SELECT 'x' || i, 'x' || i, 'action', 'order_bad_signature', 'notify', 0, 'u' || (i / 5), 'o' || i, '', '', '', '', '2026-06-01', '2026-06-01' FROM n`);
  run("UPDATE recharge_events SET last_seen_at = '2026-06-02' WHERE user_id = ?", alice);
  for (const own of mine.slice(0, 5)) await forge(own);
  const count = (condition: string) => db.getDb().prepare(`SELECT COUNT(*) AS n FROM recharge_events WHERE ${condition}`).get()?.n;
  assert.deepEqual([count("verified = 0"), count(`order_no = '${orderNo}'`)], [2000, 1]);
});

test("a wrong key is noticed even while someone floods the endpoint", async () => {
  await configure({ merchantKey: otherKey }); // 管理员填错了密钥
  for (let index = 0; index < 100; index += 1) {
    await send(notifyRoute.GET, null, { url: `/api/pay/notify?out_trade_no=${index}&sign=${"0".repeat(32)}` });
  }
  const { order } = (await create(alice)).body;
  const params = mock.signed({ pid: defaultPid, trade_no: "T1", out_trade_no: order.orderNo, type: "alipay", name: "x", money: "10", trade_status: "TRADE_SUCCESS" });
  const notify = () => send(notifyRoute.GET, null, { url: `/api/pay/notify?${new URLSearchParams(params)}` });
  assert.equal((await notify()).body, "fail");
  assert.deepEqual((await events("category=action")).map(({ orderNo, reason }) => [reason, orderNo]), [["order_bad_signature", order.orderNo]]);
  const { settings } = (await send(adminSettingsRoute.GET, admin)).body;
  assert.equal(settings.recentSignatureFailures, 1);
  assert.match(settings.warnings.join(), /1 笔真实订单收到了验签失败的通知。请检查商户密钥是否填对/);
  // 改对之后提示消失，平台重发的通知正常到账
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal((await saveSettings({ merchantKey: defaultKey })).body.settings.recentSignatureFailures, 0);
  assert.equal((await notify()).body, "success");
  assert.equal(balance(), 1000);
});

test("replaying notices does not take the write lock", async () => {
  await configure();
  const { remote } = await openOrder();
  await mock.notify(remote);
  await mock.notify(remote, { params: { trade_no: "SECOND" } });
  const waiting = await openOrder(bob);
  await mock.notify(waiting.remote, { sign: "0".repeat(32) });
  const writer = new DatabaseSync(appConfig.databasePath);
  writer.exec("BEGIN IMMEDIATE");
  db.getDb().exec("PRAGMA busy_timeout = 0");
  try {
    assert.equal((await mock.notify(remote)).text, "success");
    assert.equal((await mock.notify(remote, { params: { trade_no: "SECOND" } })).text, "success");
    assert.equal((await mock.notify(waiting.remote, { sign: "1".repeat(32) })).status, 400);
  } finally {
    writer.exec("ROLLBACK");
    writer.close();
  }
});

test("a trade number that arrives later is filled in instead of being called a second payment", async () => {
  await configure();
  const { order, remote } = await openOrder();
  mock.setControl({ query: { code: 1, status: 1, out_trade_no: order.orderNo, money: "10.00" } });
  assert.equal((await check(alice, order.orderNo)).body.result, "paid");
  assert.equal((await readOrder(alice, order.orderNo)).body.order.tradeNo, null);
  assert.equal((await mock.notify(remote)).text, "success");
  assert.equal((await readOrder(alice, order.orderNo)).body.order.tradeNo, remote.tradeNo);
  assert.deepEqual([balance(), (await events()).length], [1000, 0]);
  // 之后真的有第二笔付款时仍然提醒
  await mock.notify(remote, { params: { trade_no: "SECOND" } });
  assert.deepEqual((await events()).map(({ reason }) => reason), ["duplicate_payment"]);
});

test("text from outside is shortened and returned as data", async () => {
  await configure();
  const { order, remote } = await openOrder();
  const script = "<script>alert(1)</script>";
  mock.setControl({ query: { code: -3, msg: `${script}\u0000\n${"很长".repeat(500)}` } });
  const { body } = await adminCheck(admin, order.orderNo);
  assert.ok(body.message.length <= 220 && body.message.includes("<script>") && !/[\u0000\n]/.test(body.message));
  await mock.notify(remote, { params: { money: `${script}\u0007${"x".repeat(500)}` } });
  const [event] = await events();
  assert.ok(event.amount.length <= 64 && !event.amount.includes("\u0007"));
  assert.match((await send(adminEventsRoute.GET, admin)).headers.get("content-type") ?? "", /^application\/json/);
});

test("no failure of any kind puts the word success in the reply", async () => {
  const replies: Array<{ status: number; body: string }> = [];
  const notify = async (options: Parameters<typeof send>[2]) => replies.push(await send(options?.method === "POST" ? notifyRoute.POST : notifyRoute.GET, null, options));
  const forged = `/api/pay/notify?out_trade_no=1&sign=${"0".repeat(32)}&success=success`;
  await notify({ url: forged }); // 从未配置
  await configure();
  const { order, remote } = await openOrder();
  remote.status = 1;
  const signed = `/api/pay/notify?${new URLSearchParams(mock.signed(mock.noticeParams(remote)))}`;
  await saveSettings({ enabled: false });
  for (const options of [{}, { url: forged }, { url: `${signed}&money=10` }, { method: "POST", raw: "success=1" }, { method: "POST", raw: "x".repeat(20_000) }]) await notify(options);
  for (let index = 0; index < 70; index += 1) await notify({ url: `${forged}${index}` });
  // 写入流水时出错：整体回滚
  run("CREATE TRIGGER broken BEFORE INSERT ON credit_ledger BEGIN SELECT RAISE(ABORT, 'success'); END");
  await notify({ url: signed });
  assert.deepEqual([replies.at(-1)?.status, balance(), (await readOrder(alice, order.orderNo)).body.order.status], [500, 0, "pending"]);
  run("DROP TRIGGER broken");
  // 数据库打不开
  db.closeDb();
  const { databasePath } = appConfig;
  appConfig.databasePath = workspace;
  await notify({ url: signed });
  appConfig.databasePath = databasePath;
  assert.equal(replies.at(-1)?.status, 500);
  assert.ok(replies.every(({ body, status }) => status >= 400 && body === "fail"));
  assert.equal((await send(notifyRoute.GET, null, { url: signed })).body, "success", "恢复后平台重发即可到账");
});

// ---- 修改设置 ----

test("changing where the money goes needs the admin's password", async () => {
  await configure();
  const attempt = async (body: object) => {
    const result = await saveSettings({ currentPassword: undefined, ...body });
    return [result.status, result.body.code];
  };
  const before = JSON.stringify(db.getRechargeSettings());
  for (const change of [{ gatewayUrl: "https://evil.example", merchantKey: otherKey }, { merchantId: "6666" }, { merchantKey: otherKey }, { enabled: false, merchantId: "6666" }, { enabled: false, merchantKey: otherKey }]) {
    assert.deepEqual(await attempt(change), [403, "password_required"], JSON.stringify(change));
    assert.deepEqual(await attempt({ ...change, currentPassword: "wrong-password" }), [403, "password_incorrect"]);
  }
  assert.equal(JSON.stringify(db.getRechargeSettings()), before);
  // 猜对和猜错密钥得到的答复相同
  assert.deepEqual(await attempt({ merchantKey: defaultKey }), [403, "password_required"]);
  // 不涉及收款账户的修改，以及提交相同的值，不需要密码
  assert.equal((await saveSettings({ currentPassword: undefined, titleTemplate: "充值 {credits}{unit}", minAmount: "2", enabled: true, gatewayUrl, merchantId: defaultPid })).status, 200);
  // 关闭充值是止损动作：不需要密码；重新开启仍然需要
  assert.deepEqual(await attempt({ enabled: false }), [200, undefined]);
  assert.equal(db.getRechargeSettings().enabled, false);
  assert.deepEqual(await attempt({ enabled: true }), [403, "password_required"]);
  assert.deepEqual(await attempt({ enabled: true, currentPassword: password }), [200, undefined]);
});

test("someone guessing the password with a stolen login loses that login, not the real admin's", async () => {
  await configure();
  const [stolen, own] = [createUserSession(admin).token, createUserSession(admin).token];
  const guess = (session: string, currentPassword: string, merchantId = "6666") => saveSettings({ merchantId, currentPassword }, admin, session);
  // 同时发很多个也只校验 10 次；即使第 11 个是正确的
  const together = await Promise.all([...Array.from({ length: 10 }, () => guess(stolen, "wrong")), guess(stolen, password)]);
  assert.deepEqual(together.map(({ status }) => status).filter((status) => status === 200).length, 0);
  assert.deepEqual([together[10].status, together[10].body.code], [401, "password_locked"]);
  assert.equal((await send(adminSettingsRoute.GET, admin, { session: stolen })).status, 401, "这个登录已经失效");
  assert.equal(db.getRechargeSettings().merchantId, defaultPid);
  // 真正的管理员照常可以修改，并且能看到发生过什么
  const { body, status } = await guess(own, password);
  assert.deepEqual([status, body.settings.merchantId], [200, "6666"]);
  assert.deepEqual(body.settings.securityAlerts.map(({ email, kind }: { email: string; kind: string }) => [kind, email]), [["password_exhausted", "admin@example.test"]]);
  // 输错几次之后输对，次数清零
  for (let round = 0; round < 3; round += 1) {
    for (let index = 0; index < 9; index += 1) assert.equal((await guess(own, "wrong", `${round}`)).body.code, "password_incorrect");
    assert.equal((await guess(own, password, `${round}`)).status, 200);
  }
});

test("a stolen session cannot create or promote an admin to get around the password", async () => {
  await configure();
  const created = db.createUser({ email: "evil@example.test", name: "evil", passwordHash, role: "admin", groupId: null, monthlyQuota: 0 }).id;
  db.updateUser(bob, { role: "admin" });
  for (const userId of [created, bob]) {
    const { body, status } = await saveSettings({ merchantId: "6666" }, userId);
    assert.deepEqual([status, body.code], [403, "admin_too_new"]);
  }
  // 把原来的管理员删掉也不行
  db.deleteUser(admin);
  assert.equal((await saveSettings({ merchantId: "6666" }, created)).body.code, "admin_too_new");
  assert.equal((await saveSettings({ enabled: false, merchantId: "6666" }, created)).body.code, "admin_too_new", "不能借关闭的名义改账户");
  assert.equal((await saveSettings({ enabled: false, currentPassword: undefined }, created)).status, 200, "紧急关闭不受限制");
  assert.equal((await saveSettings({ enabled: true }, created)).body.code, "admin_too_new");
  // 改名等操作不会重新计时；满 24 小时后可以修改，不会永久锁死
  run("UPDATE users SET admin_since = ? WHERE id = ?", new Date(Date.now() - 1.01 * dayMs).toISOString(), created);
  db.updateUser(created, { name: "renamed", role: "admin" });
  assert.equal((await saveSettings({ merchantId: "6666" }, created)).status, 200);
  db.updateUser(created, { role: "member" });
  assert.equal(db.getUserById(created)?.admin_since, null);
});

test("every change of the payment settings is recorded without the key", async () => {
  await configure();
  await saveSettings({ minAmount: "2" });
  await saveSettings({ minAmount: "2.00" }); // 没有变化，不记录
  await saveSettings({ merchantId: "1" , currentPassword: "wrong" }); // 被拒绝，不记录
  await saveSettings({ merchantKey: otherKey, methods: [{ type: "alipay", label: "支付宝", enabled: true }] });
  const { changes, total } = (await send(adminChangesRoute.GET, admin)).body;
  assert.equal(total, 3);
  assert.deepEqual(changes.map(({ actorEmail }: { actorEmail: string }) => actorEmail), Array(3).fill("admin@example.test"));
  assert.deepEqual(changes[0].changes, [
    { field: "methods", before: "支付宝(alipay)、微信支付(wxpay)、QQ 钱包(qqpay)：关闭", after: "支付宝(alipay)" }, { field: "merchantKey", before: null, after: null },
  ]);
  assert.deepEqual(changes[1].changes, [{ field: "minAmount", before: "1.00", after: "2.00" }]);
  assert.deepEqual(changes[2].changes, [
    { field: "enabled", before: "关闭", after: "开启" }, { field: "gatewayUrl", before: "", after: gatewayUrl }, { field: "merchantId", before: "", after: defaultPid },
    { field: "merchantKey", before: null, after: null },
  ]);
  assert.ok(!JSON.stringify(db.getDb().prepare("SELECT * FROM recharge_setting_changes").all()).includes(defaultKey));
});

// ---- 收款账户的判断 ----

test("an order is tied to both the merchant number and the gateway", async () => {
  await configure();
  const { order, remote } = await openOrder();
  await switchMerchant(defaultPid); // 另一个平台恰好分配了相同的商户号
  const own = (await readOrder(alice, order.orderNo)).body.order;
  assert.deepEqual([own.status, own.payUrl], ["pending", null], "可能已经在原平台付过，不能再付一次");
  assert.equal((await mock.notify(remote)).text, "fail");
  assert.deepEqual((await events()).map(({ reason }) => reason), ["merchant_changed"], "不能误认为是密钥填错");
  assert.equal((await send(adminSettingsRoute.GET, admin)).body.settings.recentSignatureFailures, 0);
});

test("a platform that moves to a new address still gets its earlier payments credited", async () => {
  await configure();
  const { remote } = await openOrder();
  await saveSettings({ gatewayUrl: "https://new.pay.example.com", merchantKey: defaultKey });
  assert.equal((await mock.notify(remote)).text, "success", "签名证明来自持有当前密钥的平台");
  assert.equal(balance(), 1000);
});

test("an admin checking for a user does not use up the user's own checks", async () => {
  await configure();
  const { order } = await openOrder();
  for (let index = 0; index < 10; index += 1) assert.equal((await adminCheck(admin, order.orderNo)).body.result, "unpaid");
  assert.equal((await check(alice, order.orderNo)).body.result, "unpaid");
});

// ---- 异常记录的处理 ----

test("problems can be marked as handled, stay on record, and leave the to-do count", async () => {
  await configure();
  const { order, remote } = await openOrder();
  await mock.notify(remote);
  await payAgain(remote);
  const other = await openOrder(bob);
  await mock.notify(other.remote, { params: { money: "1" } });
  const list = async (query: string) => (await send(adminEventsRoute.GET, admin, { url: `/?${query}` })).body;
  const resolve = (id: string, body?: object) => send(adminResolveRoute.POST, admin, { method: "POST", params: { id }, ...(body ? { body } : { raw: "" }) });
  const duplicate = (await events()).find(({ reason }) => reason === "duplicate_payment")!;
  const { body } = await resolve(duplicate.id, { note: "已在平台退款" });
  assert.deepEqual([body.event.resolved.note, body.event.resolved.actorEmail, body.event.resolved.at > duplicate.firstSeenAt], ["已在平台退款", "admin@example.test", true]);
  const open = await list("status=open");
  assert.deepEqual([open.total, open.actionTotal, open.events[0].reason], [1, 1, "amount_mismatch"]);
  const done = await list("status=resolved");
  assert.deepEqual([done.total, done.actionTotal, done.events[0].id], [1, 1, duplicate.id]);
  assert.deepEqual((await list("")).events.map(({ reason }: RechargeEvent) => reason), ["amount_mismatch", "duplicate_payment"], "没处理的在前");
  // 重复标记保留第一次的记录；平台重发相同的内容不会重新打开
  assert.equal((await resolve(duplicate.id, { note: "改写" })).body.event.resolved.note, "已在平台退款");
  run("UPDATE recharge_events SET last_seen_at = '2026-01-01T00:00:00.000Z'");
  await payAgain(remote);
  assert.deepEqual([(await list("status=resolved")).events[0].count, (await list("")).actionTotal], [2, 1]);
  assert.equal((await resolve((await list("status=open")).events[0].id)).status, 200, "备注可以不填");
  assert.equal((await resolve("rev_missing")).body.code, "event_not_found");
  assert.equal((await resolve(duplicate.id, { note: "x".repeat(201) })).status, 400);
  assert.equal(order.orderNo, duplicate.orderNo);
});

test("handled records are never pushed out by new ones", async () => {
  await configure();
  const forge = async () => {
    const { order, remote } = await openOrder();
    await mock.notify(remote, { sign: "0".repeat(32) });
    age(order.orderNo, 1);
    return order.orderNo;
  };
  const handled = await forge();
  const [event] = await events();
  await send(adminResolveRoute.POST, admin, { method: "POST", params: { id: event.id }, raw: "" });
  run("UPDATE recharge_events SET last_seen_at = '2026-01-01T00:00:00.000Z'");
  const latest: string[] = [];
  for (let index = 0; index < 7; index += 1) {
    latest.push(await forge());
    run("UPDATE recharge_events SET last_seen_at = ? WHERE resolved_at IS NULL AND last_seen_at > '2026-06-01'", `2026-02-0${index + 1}T00:00:00.000Z`); // 每次间隔一天
  }
  assert.deepEqual((await events("status=open")).map(({ orderNo }) => orderNo).sort(), latest.slice(-5).sort(), "每个用户最多 5 条未处理的");
  assert.deepEqual((await events("status=resolved")).map(({ orderNo }) => orderNo), [handled]);
});

test("a handled signature failure reopens when a different payment shows up for the same order", async () => {
  await configure();
  const { remote } = await openOrder();
  await switchMerchant();
  // 用户自己先伪造了一次，管理员查过后标记为已处理；之后原平台真正的通知到了
  await mock.notify(remote, { params: { trade_no: "FAKE" } });
  const [event] = await events();
  await send(adminResolveRoute.POST, admin, { method: "POST", params: { id: event.id }, body: {} });
  run("UPDATE recharge_events SET last_seen_at = '2026-01-01T00:00:00.000Z'");
  await mock.notify(remote);
  const [reopened] = await events("status=open");
  assert.deepEqual([reopened.id, reopened.tradeNo, reopened.resolved], [event.id, remote.tradeNo, null]);
});

// ---- 其他 ----

test("the change log can be narrowed to the receiving account", async () => {
  await configure();
  await saveSettings({ minAmount: "2" });
  await saveSettings({ enabled: false });
  await saveSettings({ titleTemplate: "充值 {credits}{unit}" });
  const fields = async (query: string) => (await send(adminChangesRoute.GET, admin, { url: `/?${query}` })).body.changes.map(({ changes }: { changes: Array<{ field: string }> }) => changes.map(({ field }) => field).join());
  assert.deepEqual(await fields("scope=account"), ["enabled", "enabled,gatewayUrl,merchantId,merchantKey"]);
  assert.equal((await fields("")).length, 4);
});

/** 在下一次开始写事务之前执行：相当于另一个进程恰好在“先读一次”和“开始写”之间做了什么 */
async function beforeNextWrite<T>(interrupt: () => void, action: () => Promise<T>): Promise<T> {
  const { exec } = DatabaseSync.prototype;
  let pending = true;
  DatabaseSync.prototype.exec = function (sql: string) {
    if (sql === "BEGIN IMMEDIATE" && pending) {
      pending = false;
      interrupt();
    }
    return exec.call(this, sql);
  };
  try {
    return await action();
  } finally {
    DatabaseSync.prototype.exec = exec;
    assert.equal(pending, false, "没有执行到写事务");
  }
}

test("settings changed by someone else while the password is being checked are not overwritten", async () => {
  await configure();
  const change = () => {
    const other = new DatabaseSync(appConfig.databasePath);
    other.exec("UPDATE app_settings SET value = json_set(value, '$.merchantId', '3003') WHERE key = 'recharge_settings'");
    other.close();
  };
  const { body, status } = await beforeNextWrite(change, () => saveSettings({ merchantKey: otherKey }));
  assert.deepEqual([status, body.code], [409, "settings_conflict"]);
  const { merchantId, merchantKey } = db.getRechargeSettings();
  assert.deepEqual([merchantId, merchantKey], ["3003", defaultKey]);
  assert.equal((await send(adminChangesRoute.GET, admin)).body.total, 1);
});

test("an admin who is disabled while the password is being checked changes nothing", async () => {
  await configure();
  const { body, status } = await beforeNextWrite(() => run("UPDATE users SET status = 'disabled' WHERE id = ?", admin), () => saveSettings({ merchantId: "6666" }));
  assert.deepEqual([status, body.code, db.getRechargeSettings().merchantId], [403, "forbidden", defaultPid]);
});

test("hourly maintenance continues when one of its jobs fails", async () => {
  await configure();
  const { order } = await openOrder();
  age(order.orderNo, 400);
  run("CREATE TRIGGER broken_reset BEFORE INSERT ON credit_ledger WHEN NEW.type = 'monthly_reset' BEGIN SELECT RAISE(ABORT, 'reset failed'); END");
  await runMaintenance();
  assert.ok(outputs.some((line) => line.includes("monthly credit reset failed: reset failed")));
  assert.ok(outputs.some((line) => line.includes("removed 1 unpaid recharge order")));
  // 反过来：订单清理失败时，图片清理照常执行
  run("DROP TRIGGER broken_reset");
  const second = (await create(bob)).body.order.orderNo;
  age(second, 400);
  run("CREATE TRIGGER broken_orders BEFORE DELETE ON recharge_orders BEGIN SELECT RAISE(ABORT, 'orders failed'); END");
  db.setAppSetting("image_retention_days", "1");
  const task = db.createGenerationTask({
    userId: bob, mode: "text_to_image", prompt: "p", negativePrompt: null, size: "auto", quantity: 1, templateId: null, sourceImageId: null, referenceStrength: 0.6, styleStrength: 0.7,
  });
  db.claimQueuedTasks(1);
  db.completeTask(task.id, [{ id: "img_old", filePath: "old.png", width: 1, height: 1, pixels: null }]);
  run("UPDATE generated_images SET created_at = '2026-01-01T00:00:00.000Z'");
  await runMaintenance();
  assert.ok(outputs.some((line) => line.includes("recharge order cleanup failed: orders failed")));
  assert.ok(outputs.some((line) => line.includes("cleaned 1 expired image(s)")));
});
