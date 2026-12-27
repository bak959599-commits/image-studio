// 查单答复的分类、线下核实入账、重新核对和作废。通知和付款后跳回要先问平台，见 recharge-notice.node.ts。
import { createServer } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as adminLedgerRoute from "../app/api/admin/credits/ledger/route";
import * as adminOrdersRoute from "../app/api/admin/recharge/orders/route";
import * as notifyRoute from "../app/api/pay/notify/route";
import * as ledgerRoute from "../app/api/credits/ledger/route";
import { createUserSession } from "../lib/auth";
import * as db from "../lib/db";
import { queryLimits } from "../lib/recharge-check";
import { createMockEpay, defaultKey, defaultPid } from "../scripts/mock-epay-gateway.mjs";
import {
  admin, adminCheck, adminOrder, age, alice, balance, bob, breakQueries, check, configure, confirm, create, events, gatewayUrl, goBack, legacyPlatform, listen, mock, openOrder,
  otherKey, password, queries, readOrder, replay, run, saveSettings, send, switchMerchant, topups, voidOrder, vouch,
} from "./fixtures/recharge-harness";

// ---- 查单答复的分类 ----

test("only an explicit answer counts as unpaid, and the user is always told not to pay twice", async () => {
  await configure();
  const { order } = await openOrder();
  const row = { code: 1, msg: "succ", trade_no: "T", out_trade_no: order.orderNo, pid: Number(defaultPid), money: "10.00" };
  const answers: Array<[unknown, string, RegExp]> = [
    [{ ...row, status: 0 }, "unpaid", /未付款/],
    [{ code: -1, msg: "订单号不存在" }, "unpaid", /没有这笔订单.*“订单号不存在”/],
    [{ code: -1, msg: "商户订单号不存在" }, "unpaid", /“商户订单号不存在”/],
    [{ ...row, status: 2 }, "abnormal", /已退款/],
    [{ ...row, status: 3 }, "abnormal", /已冻结/],
    [{ ...row, status: 4 }, "abnormal", /预授权/],
    [{ ...row, status: "TRADE_SUCCESS" }, "abnormal", /无法识别.*TRADE_SUCCESS/],
    [{ ...row, status: true }, "abnormal", /无法识别.*true/],
    [row, "abnormal", /没有返回 status/],
    // 先核对是不是这笔订单，再看状态
    [{ ...row, status: 0, out_trade_no: "9".repeat(32) }, "unavailable", /另一笔订单.*9999/],
    [{ ...row, status: 1, out_trade_no: undefined }, "unavailable", /没有返回商户订单号/],
    [{ code: 1, data: { ...row, status: 1 } }, "unavailable", /没有返回商户订单号/],
    [{ code: -3, msg: "PID不存在" }, "unavailable", /“PID不存在”/],
    [{ code: -1, msg: "接口不存在" }, "unavailable", /“接口不存在”/],
    [{ code: -3, msg: "用户不存在" }, "unavailable", /“用户不存在”/],
    [{ code: -1, msg: "订单未支付" }, "unavailable", /“订单未支付”/],
    [{ code: -1 }, "unavailable", /没有文字说明/],
    [{}, "unavailable", /没有文字说明/],
  ];
  for (const [query, result, message] of answers) {
    mock.setControl({ query });
    const byAdmin = (await adminCheck(admin, order.orderNo)).body;
    assert.deepEqual([byAdmin.result, message.test(byAdmin.message)], [result, true], `${JSON.stringify(query)} -> ${byAdmin.result} ${byAdmin.message}`);
    run("DELETE FROM recharge_queries");
    const byUser = (await check(alice, order.orderNo)).body;
    assert.equal(byUser.result, result);
    assert.match(byUser.message, /不要再次付款/);
    if (result === "abnormal") assert.match(byUser.message, /管理员/);
    assert.ok(!/TRADE_SUCCESS|PID|status/.test(byUser.message), "平台的原话不给用户看");
    run("DELETE FROM recharge_queries");
  }
  assert.equal(balance(), 0);
});

test("a trade number sent as a huge JSON number is left empty instead of being stored wrong", async () => {
  let body = "";
  const platform = await listen(createServer((_, response) => response.end(body)));
  await configure({ gatewayUrl: platform });
  const { orderNo } = (await create(alice)).body.order;
  body = `{"code":1,"status":1,"out_trade_no":"${orderNo}","pid":${defaultPid},"money":"10.00","trade_no":2026122410000012345}`;
  assert.equal((await check(alice, orderNo)).body.result, "paid");
  assert.equal((await adminOrder(orderNo)).tradeNo, null);
  const params = mock.signed({ pid: defaultPid, trade_no: "2026122410000012345", out_trade_no: orderNo, type: "alipay", name: "x", money: "10", trade_status: "TRADE_SUCCESS" });
  assert.equal((await send(notifyRoute.GET, null, { url: `/api/pay/notify?${new URLSearchParams(params)}` })).body, "success");
  assert.deepEqual([(await adminOrder(orderNo)).tradeNo, (await events()).length, balance()], ["2026122410000012345", 0, 1000]);
});

test("payment codes with dots work from the settings to the credited order", async () => {
  await configure({ methods: [{ type: "usdt.trc20", label: "USDT", enabled: true }, { type: "Pay-Pal_2", label: "PayPal", enabled: true }] });
  const { order } = (await create(alice, "10.00", "usdt.trc20")).body;
  await fetch(order.payUrl);
  const remote = mock.orders.get(order.orderNo)!;
  assert.equal(remote.type, "usdt.trc20");
  assert.equal((await mock.notify(remote)).text, "success");
  assert.equal(balance(), 1000);
  for (const type of ["a&b", ".x", "x".repeat(31), "支付宝"]) {
    assert.equal((await saveSettings({ methods: [{ type, label: "x", enabled: true }] })).status, 400, type);
  }
});

test("leaving the checkout and paying later works whatever the site is called", async () => {
  await configure({ titleTemplate: "{site} - {credits} {unit} - {amount} CNY" });
  db.setAppSetting("site_title", "🎨 A Rather Long English Site Title For Image Generation And Editing Studio");
  const { order } = (await create(alice)).body;
  for (let visit = 0; visit < 2; visit += 1) {
    assert.match(await (await fetch((await readOrder(alice, order.orderNo)).body.order.payUrl)).text(), /模拟收银台/, `第 ${visit + 1} 次打开`);
  }
  const { name } = mock.orders.get(order.orderNo)!;
  assert.ok(name.length <= 64 && name.startsWith("A Rather Long"), name);
});

// ---- 旧版平台：同一个商户订单号有多条记录 ----

test("on a platform with one row per visit, the row that was paid can be found by its trade number", async () => {
  const legacy = await legacyPlatform();
  const { order } = (await create(alice)).body;
  await fetch(order.payUrl);
  await fetch(order.payUrl);
  assert.equal(legacy.rows.length, 2);
  legacy.rows[1].status = 1; // 付的是第二次打开的，通知丢失
  const checked = (await adminCheck(admin, order.orderNo)).body;
  assert.deepEqual([checked.result, /多条商户订单号相同的记录/.test(checked.message)], ["unpaid", true]);
  const { body, status } = await confirm(admin, order.orderNo, { tradeNo: legacy.rows[1].tradeNo });
  assert.deepEqual([status, body.order.paidVia, body.order.tradeNo, body.order.manual, balance()], [200, "admin", legacy.rows[1].tradeNo, null, 1000]);
  assert.equal((await legacy.notify(legacy.rows[1])).text, "success");
  assert.deepEqual([balance(), (await events()).length], [1000, 0]);

  // 跳回时带着交易号，同样能查到付了款的那一条
  const { order: second } = (await create(alice)).body;
  await fetch(second.payUrl);
  await fetch(second.payUrl);
  legacy.rows[3].status = 1;
  await goBack(legacy.returnUrl(legacy.rows[3]));
  assert.equal(balance(), 2000);
});

test("a refunded first row does not block the paid second one, and is never credited itself", async () => {
  const legacy = await legacyPlatform();
  const { order } = (await create(alice)).body;
  await fetch(order.payUrl);
  await fetch(order.payUrl);
  Object.assign(legacy.rows[0], { status: 2 });
  for (const attempt of [confirm, vouch]) {
    const refused = await attempt(admin, order.orderNo, { tradeNo: legacy.rows[0].tradeNo });
    assert.deepEqual([refused.status, refused.body.code, /已退款/.test(refused.body.error)], [409, "payment_refused", true]);
    // 第二条没有付款
    assert.equal((await attempt(admin, order.orderNo, { tradeNo: legacy.rows[1].tradeNo })).body.code, "trade_unpaid");
    // 编号不存在时，按商户订单号查到的“已退款”仍然作数
    assert.equal((await attempt(admin, order.orderNo, { tradeNo: "no-such-trade" })).body.code, "payment_refused");
  }
  legacy.rows[1].status = 1;
  assert.equal((await confirm(admin, order.orderNo, { tradeNo: legacy.rows[1].tradeNo })).status, 200);
  assert.equal(balance(), 1000);
});

// ---- 线下核实入账 ----

test("whatever the platform says, nothing is credited unless it confirms or the admin vouches with a password", async () => {
  await configure();
  const paid = await openOrder();
  await mock.notify(paid.remote); // 用户只付了这一笔
  const unclear: Array<[string, unknown, string]> = [
    ["订单未支付", { code: -1, msg: "订单未支付" }, "订单未支付"],
    ["未找到订单", { code: -1, msg: "未找到订单" }, "未找到订单"],
    ["没有该订单", { code: 0, msg: "没有该订单" }, "没有该订单"],
    ["订单已关闭", { code: -1, msg: "订单已关闭" }, "订单已关闭"],
    ["商户订单号不存在", { code: -1, msg: "商户订单号不存在" }, "商户订单号不存在"],
    ["订单号不存在", { code: -1, msg: "订单号不存在" }, "订单号不存在"],
    ["order not found", { code: -1, msg: "order not found" }, "order not found"],
    ["没有文字说明", { code: -1 }, "没有文字说明"],
    ["空对象", {}, "没有文字说明"],
    ["返回另一笔订单", { code: 1, status: 1, out_trade_no: "9".repeat(32), trade_no: "X", pid: defaultPid, money: "10" }, "9".repeat(32)],
    ["没带订单号", { code: 1, status: 1, trade_no: "X", pid: defaultPid, money: "10" }, "没有返回商户订单号"],
    ["没有状态", null, "没有返回 status"],
    ["密钥错误", { code: -3, msg: "商户密钥错误" }, "商户密钥错误"],
    ["维护", { code: -3, msg: "系统维护中" }, "系统维护中"],
  ];
  for (const [index, [name, query, words]] of unclear.entries()) {
    const { orderNo } = (await create(bob)).body.order;
    mock.setControl({ query: query ?? { code: 1, out_trade_no: orderNo, trade_no: "X", pid: defaultPid, money: "10" } });
    // 骗局：拿已到账那笔付款的支付宝流水号，说这一笔付了没到账。平台的交易号对不上，查重发现不了
    const tradeNo = `20261224220014000012345678${String(index).padStart(2, "0")}`;
    const before = balance(bob);
    const first = await confirm(admin, orderNo, { tradeNo });
    assert.deepEqual([first.status, first.body.code], [409, "cannot_verify"], name);
    assert.ok(first.body.error.includes(words) && first.body.error.length <= 600, `${name}: ${first.body.error}`);
    // 只声明不输密码、密码不对都不行
    assert.equal((await confirm(admin, orderNo, { tradeNo, verifiedOnPlatform: true })).body.code, "password_required");
    assert.equal((await confirm(admin, orderNo, { tradeNo, currentPassword: password })).body.code, "cannot_verify", "只输密码不声明");
    assert.equal((await confirm(admin, orderNo, { tradeNo, verifiedOnPlatform: true, currentPassword: "wrong" })).body.code, "password_incorrect");
    // 从平台抄来的商户订单号对不上：骗局在这里就被拦下
    assert.equal((await vouch(admin, orderNo, { tradeNo, merchantOrderNo: paid.order.orderNo })).body.code, "merchant_order_mismatch");
    assert.equal(balance(bob), before, name);

    const forced = await vouch(admin, orderNo, { tradeNo, note: "看过平台后台" });
    assert.equal(forced.status, 200, `${name}: ${forced.body.error}`);
    const { manual, paidVia, tradeNo: confirmed } = await adminOrder(orderNo);
    assert.deepEqual([paidVia, confirmed, manual?.unverified, manual?.actorEmail, manual?.note], ["manual", null, true, "admin@example.test", "看过平台后台"]);
    assert.ok(`${manual?.reason}${manual?.platformReply}`.includes(words) && manual?.reason, name);
    assert.equal(balance(bob), before + 1000);
    age(orderNo, 1);
    run("DELETE FROM recharge_queries");
  }
  assert.equal(balance(alice), 1000);
});

test("a definite no from the platform cannot be overridden, not even with a password", async () => {
  await configure();
  const [{ order, remote }, other] = [await openOrder(), await openOrder(bob)];
  other.remote.status = 1;
  for (const attempt of [confirm, vouch]) {
    const refused = async (tradeNo: string) => {
      const { body, status } = await attempt(admin, order.orderNo, { tradeNo });
      return [status, body.code];
    };
    assert.deepEqual(await refused(other.remote.tradeNo), [409, "trade_no_other_order"], "交易号属于别人的订单");
    assert.deepEqual(await refused(remote.tradeNo), [409, "trade_unpaid"]);
    for (const status of [2, 3, 4]) {
      remote.status = status;
      assert.deepEqual(await refused(remote.tradeNo), [409, "payment_refused"], `status ${status}`);
      assert.equal((await check(alice, order.orderNo)).body.order.status, "pending");
      run("DELETE FROM recharge_queries");
    }
    remote.status = 0;
    mock.setControl({ query: { code: 1, status: 1, out_trade_no: order.orderNo, pid: defaultPid, money: "9.99", trade_no: "T" } });
    assert.deepEqual(await refused("T"), [409, "platform_mismatch"]);
    mock.setControl({});
  }
  assert.deepEqual([balance(), topups().length], [0, 0]);
  // 平台确认已付款：按正常到账处理，管理员填的编号不作数，也不需要密码
  remote.status = 1;
  const { body } = await confirm(admin, order.orderNo, { tradeNo: "looks-real" });
  assert.deepEqual([body.order.paidVia, body.order.tradeNo, body.order.manual, balance()], ["admin", remote.tradeNo, null, 1000]);
});

test("a platform that ignores the trade number never makes another row look like the right one", async () => {
  await configure();
  const { order, remote } = await openOrder();
  mock.setControl({ ignoreTradeNo: true });
  const { body } = await confirm(admin, order.orderNo, { tradeNo: "ALIPAY-1" });
  assert.deepEqual([body.code, /未付款.*不支持按交易号查询/.test(body.error)], ["cannot_verify", true]);
  assert.equal(queries().at(-1)?.query.trade_no, "ALIPAY-1");
  remote.status = 1;
  assert.equal((await confirm(admin, order.orderNo, { tradeNo: "ALIPAY-1" })).body.order.tradeNo, remote.tradeNo);
});

test("the form rejects look-alike trade numbers and the site's own order numbers", async () => {
  await configure();
  const paid = await openOrder();
  paid.remote.tradeNo = "AbC-123";
  await mock.notify(paid.remote);
  const { order } = await openOrder(bob);
  breakQueries();
  for (const tradeNo of ["AbC-123,", '"AbC-123"', "#AbC-123", "AbC-123.", "ＡＢＣ-123", "AbC 123", "", "x".repeat(65)]) {
    assert.equal((await vouch(admin, order.orderNo, { tradeNo })).status, 400, tradeNo);
  }
  for (const tradeNo of ["AbC-123", " abc-123 ", "ABC-123\n"]) {
    const { body, status } = await vouch(admin, order.orderNo, { tradeNo });
    assert.deepEqual([status, body.code, body.error.includes(paid.order.orderNo)], [409, "trade_no_used", true]);
  }
  for (const tradeNo of [order.orderNo, paid.order.orderNo]) {
    assert.equal((await vouch(admin, order.orderNo, { tradeNo })).body.code, "trade_no_is_order_no");
  }
  for (const body of [{ tradeNo: "T", merchantOrderNo: undefined }, { tradeNo: "T", merchantOrderNo: "" }, { tradeNo: "T", extra: 1 }]) {
    assert.equal((await vouch(admin, order.orderNo, body)).status, 400);
  }
  assert.equal(balance(bob), 0);
});

test("an order from the previous account can be vouched for exactly once, and the record says who did it", async () => {
  await configure();
  const { order, remote } = await openOrder();
  const { next } = await switchMerchant();
  assert.equal((await confirm(admin, "1".repeat(32), { tradeNo: "T" })).status, 404);
  assert.match((await confirm(admin, order.orderNo, { tradeNo: remote.tradeNo })).body.error, /更换前的收款账户/);
  assert.equal(next.requests.length, 0, "不向新的平台查询");
  // 同时提交两次，哪一次先完成不一定
  const note = "原平台已核实，用户很着急";
  const both = await Promise.all([1, 2].map(() => vouch(admin, order.orderNo, { tradeNo: remote.tradeNo, note })));
  const [first, second] = both.sort((left, right) => left.status - right.status);
  const { manual, paidVia, status, tradeNo } = first.body.order;
  assert.deepEqual([first.status, status, paidVia], [200, "paid", "manual"]);
  assert.equal(tradeNo, null, "平台还没有确认过交易号");
  assert.deepEqual(manual, {
    tradeNo: remote.tradeNo, note, unverified: true, reason: "这笔订单属于更换前的收款账户，没有向现在的支付平台查询", platformReply: "",
    actorId: admin, actorName: "admin", actorEmail: "admin@example.test",
  });
  assert.deepEqual([second.status, second.body.code], [409, "already_paid"]);
  assert.deepEqual([balance(), topups().length], [1000, 1]);
  const { entries } = (await send(adminLedgerRoute.GET, admin, { url: "/?type=topup" })).body;
  assert.deepEqual([entries[0].actorName, entries[0].rechargeOrderNo], ["admin", order.orderNo]);
  // 备注、管理员填的编号和平台的原话只在管理端的订单里
  const own = await send(ledgerRoute.GET, alice);
  assert.equal(own.body.entries[0].note, `自助充值（管理员核实）¥10.00（支付宝），订单号 ${order.orderNo}`);
  for (const text of ["很着急", remote.tradeNo, "admin@", "manual", "voided"]) {
    assert.ok(!JSON.stringify([own.body, (await readOrder(alice, order.orderNo)).body]).includes(text), text);
  }

  // 换回原来的商户后，迟到的通知得到确认，但不会再加一次；“未经平台核对”的标记随之去掉
  await saveSettings({ gatewayUrl, merchantId: defaultPid, merchantKey: defaultKey });
  assert.equal((await mock.notify(remote)).text, "success");
  assert.deepEqual([balance(), topups().length, (await events("status=open&category=action")).length], [1000, 1, 0]);
  assert.equal((await adminOrder(order.orderNo)).manual?.unverified, false);
});

test("one payment cannot be used to credit several orders", async () => {
  await configure();
  const [paid, unpaid, other] = [await openOrder(), await openOrder(), await openOrder(bob)];
  await mock.notify(paid.remote);
  breakQueries();
  for (const { order } of [unpaid, other]) {
    assert.equal((await vouch(admin, order.orderNo, { tradeNo: paid.remote.tradeNo })).body.code, "trade_no_used");
  }
  // 担保时填过的编号同样不能再用，大小写不同也算同一个；同时提交时只有一个成功
  const both = await Promise.all([vouch(admin, unpaid.order.orderNo, { tradeNo: "Offline-1" }), vouch(admin, other.order.orderNo, { tradeNo: "OFFLINE-1" })]);
  assert.deepEqual(both.map(({ status }) => status).sort(), [200, 409]);
  assert.equal(balance(alice) + balance(bob), 2000);
  // 绕过应用直接写数据库也不行
  const third = (await create(bob)).body.order.orderNo;
  for (const tradeNo of [paid.remote.tradeNo, "offline-1"]) {
    assert.throws(() => run("UPDATE recharge_orders SET status = 'paid', manual_trade_no = ? WHERE order_no = ?", tradeNo, third), /already used/);
  }
});

test("two platforms giving out the same trade number is a coincidence, one platform moving is not", async () => {
  await configure();
  const { remote } = await openOrder();
  await mock.notify(remote);
  const { next } = await switchMerchant();
  breakQueries(next);
  const elsewhere = (await create(bob)).body.order.orderNo;
  assert.equal((await vouch(admin, elsewhere, { tradeNo: remote.tradeNo })).status, 200, "网关和商户号都不同");
  // 同一个商户号、新的网关地址：视为同一个平台
  const moved = createMockEpay();
  await saveSettings({ gatewayUrl: await listen(moved.server), merchantId: defaultPid, merchantKey: defaultKey });
  breakQueries(moved);
  const again = (await create(bob)).body.order.orderNo;
  assert.equal((await vouch(admin, again, { tradeNo: remote.tradeNo })).body.code, "trade_no_used");
});

test("an unpaid answer from another platform with the same merchant number is not a definite no", async () => {
  await configure();
  const { order } = await openOrder();
  const { next } = await switchMerchant(defaultPid);
  // 新平台恰好有一笔交易号相同的别的订单
  next.setControl({ query: { code: 1, status: 1, out_trade_no: "9".repeat(32), trade_no: "T-1", pid: defaultPid, money: "10" } });
  assert.equal((await confirm(admin, order.orderNo, { tradeNo: "T-1" })).body.code, "cannot_verify");
  assert.equal((await vouch(admin, order.orderNo, { tradeNo: "T-1" })).body.order.paidVia, "manual");
});

test("a notice whose number differs from what the admin typed asks for a comparison, not a refund", async () => {
  await configure();
  const { order, remote } = await openOrder();
  breakQueries();
  await vouch(admin, order.orderNo, { tradeNo: "alipay-serial-2026", note: "按支付宝账单核实" });
  assert.equal((await mock.notify(remote)).text, "success");
  assert.deepEqual((await events()).map(({ category, reason, tradeNo, verified }) => [category, reason, verified, tradeNo]), [["action", "manual_trade_mismatch", true, remote.tradeNo]]);
  const listed = await adminOrder("alipay-serial-2026");
  assert.deepEqual([listed.tradeNo, listed.manual?.tradeNo, listed.paidVia], [remote.tradeNo, "alipay-serial-2026", "manual"], "两个编号都保留");
  // 平台重发同一个通知不会重复提醒；第三个编号才是真的付了两次
  await mock.notify(remote);
  assert.equal((await events()).length, 1);
  await mock.notify(remote, { params: { trade_no: "SECOND" } });
  assert.deepEqual((await events()).map(({ reason }) => reason).sort(), ["duplicate_payment", "manual_trade_mismatch"]);
  assert.deepEqual([balance(), topups().length], [1000, 1]);
});

test("after the platform confirms the number the admin typed, any other number is a second payment", async () => {
  await configure();
  const { order, remote } = await openOrder();
  breakQueries();
  await vouch(admin, order.orderNo, { tradeNo: remote.tradeNo });
  await mock.notify(remote);
  assert.deepEqual([(await events()).length, (await adminOrder(order.orderNo)).tradeNo], [0, remote.tradeNo]);
  await mock.notify(remote, { params: { trade_no: "SECOND" } });
  assert.deepEqual((await events()).map(({ reason }) => reason), ["duplicate_payment"]);
});

test("an admin fooled with another order's number finds out when that order's own notice arrives", async () => {
  await configure();
  const [mine, victim] = [await openOrder(alice), await openOrder(bob)];
  breakQueries();
  await vouch(admin, mine.order.orderNo, { tradeNo: victim.remote.tradeNo }); // 对方的通知还没到，编号看起来没有用过
  assert.equal((await mock.notify(victim.remote)).text, "success", "已签名的付款必须到账，不能因为编号被占用而拒绝");
  assert.equal(balance(bob), 1000);
  const [event] = await events();
  assert.deepEqual([event.reason, event.category, event.orderNo, event.relatedOrderNo, event.userEmail], ["trade_no_reused", "action", mine.order.orderNo, victim.order.orderNo, "alice@example.test"]);
});

test("an order that was vouched for can be checked again, and only the platform can clear the mark", async () => {
  await configure();
  const { order, remote } = await openOrder();
  breakQueries();
  await vouch(admin, order.orderNo, { tradeNo: remote.tradeNo });
  mock.setControl({});
  const recheck = async () => {
    const { body } = await adminCheck(admin, order.orderNo);
    return [body.result, body.order.status, body.order.manual.unverified, body.message] as const;
  };
  // 平台恢复后如实回答，订单状态不变
  for (const [status, result, words] of [[0, "unpaid", /未付款/], [2, "abnormal", /已退款/], [4, "abnormal", /预授权/]] as const) {
    remote.status = status;
    const [actual, orderStatus, unverified, message] = await recheck();
    assert.deepEqual([actual, orderStatus, unverified], [result, "paid", true]);
    assert.ok(words.test(message) && /管理员担保入账.*没有得到支付平台的确认.*调整余额.*备注写上订单号.*“已扣回”/.test(message), message);
    // 没有收到钱时签发的跳回地址，从哪个入口进来都不能去掉标记
    for (const open of [goBack, replay]) {
      run("DELETE FROM recharge_queries");
      await open(mock.returnUrl(remote));
      const { manual, tradeNo } = await adminOrder(order.orderNo);
      assert.deepEqual([manual?.unverified, tradeNo], [true, null], `status ${status}`);
    }
  }
  assert.deepEqual((await events()).map(({ reason, verified }) => [reason, verified]), [["platform_denied", true]]);
  breakQueries();
  assert.deepEqual((await recheck()).slice(0, 3), ["unavailable", "paid", true]);
  assert.equal((await check(alice, order.orderNo)).body.result, "paid", "用户看到的仍是已到账");
  // 平台确认后标记去掉，积分没有再加
  mock.setControl({});
  remote.status = 1;
  assert.deepEqual(await recheck(), ["paid", "paid", false, null]);
  assert.deepEqual([(await adminOrder(order.orderNo)).tradeNo, balance(), topups().length], [remote.tradeNo, 1000, 1]);
  assert.deepEqual(await events(), [], "平台确认后，之前的否认不再需要处理");
});

test("checking a vouched order falls back to the order number, and a confirmation without a trade number counts", async () => {
  await configure();
  const { order, remote } = await openOrder();
  breakQueries();
  await vouch(admin, order.orderNo, { tradeNo: "ALIPAY-1" });
  mock.setControl({});
  assert.equal((await adminCheck(admin, order.orderNo)).body.result, "unpaid");
  assert.deepEqual(queries().slice(-2).map(({ query }) => query.trade_no ?? ""), ["ALIPAY-1", ""]);
  // 平台的通知不带交易号
  remote.status = 1;
  mock.setControl({ query: { code: 1, status: 1, out_trade_no: order.orderNo, pid: defaultPid, money: "10" } });
  assert.equal((await mock.notify(remote, { params: { trade_no: "" } })).text, "success");
  const { manual, tradeNo } = await adminOrder(order.orderNo);
  assert.deepEqual([manual?.unverified, tradeNo, balance()], [false, null, 1000]);
});

test("a credited order that the platform refunded later is found by checking again", async () => {
  await configure();
  const { order, remote } = await openOrder();
  await mock.notify(remote);
  const recheck = async () => (await adminCheck(admin, order.orderNo)).body;
  const fine = await recheck();
  assert.deepEqual([fine.result, fine.message, queries().at(-1)?.query.trade_no], ["paid", null, remote.tradeNo]);
  for (const [status, words] of [[2, /已退款/], [3, /已冻结/], [0, /未付款/]] as const) {
    remote.status = status;
    const { message, order: current, result } = await recheck();
    assert.deepEqual([result, current.status], [status === 0 ? "unpaid" : "abnormal", "paid"]);
    assert.ok(words.test(message) && /已经到账.*调整余额”扣回 1000 积分，备注写上订单号.*“已扣回”/.test(message), message);
  }
  breakQueries();
  const unclear = await recheck();
  assert.ok(unclear.result === "unavailable" && /系统维护.*已经到账.*没有得到支付平台的确认/.test(unclear.message), unclear.message);
  mock.setControl({ query: { code: 1, status: 1, out_trade_no: order.orderNo, trade_no: remote.tradeNo, pid: defaultPid, money: "1" } });
  assert.equal((await recheck()).result, "mismatch");
  // 只报告，不自动扣积分，也不产生记录
  assert.deepEqual([balance(), (await events()).length], [1000, 0]);
  // 换了收款账户之后不再向新平台查询
  const { next } = await switchMerchant();
  const moved = await recheck();
  assert.deepEqual([moved.result, /已经到账/.test(moved.message), next.requests.length], ["merchant_changed", true, 0]);
  assert.ok(moved.message.includes(`请到原支付平台（商户号 ${defaultPid}，${gatewayUrl}）后台查看`), moved.message);
});

test("orders the platform never confirmed can be listed, checked again, and lose the mark only then", async () => {
  await configure();
  const [signed, vouched, normal] = [await openOrder(), await openOrder(), await openOrder(bob)];
  breakQueries();
  await mock.notify(signed.remote);
  await vouch(admin, vouched.order.orderNo, { tradeNo: vouched.remote.tradeNo, note: "x" });
  mock.setControl({});
  await mock.notify(normal.remote);
  const list = async (status: string) => (await send(adminOrdersRoute.GET, admin, { url: `/?status=${status}` })).body;
  const waiting = (await create(bob)).body.order.orderNo;
  const listed = await list("unconfirmed");
  assert.deepEqual(listed.orders.map(({ orderNo }: { orderNo: string }) => orderNo).sort(), [signed, vouched].map(({ order }) => order.orderNo).sort());
  assert.deepEqual([listed.total, listed.paid.count, (await list("paid")).total], [2, 2, 3], "“已到账”也包括它们");
  for (const order of listed.orders) {
    assert.deepEqual([order.status, order.unconfirmed, order.unconfirmedReason], ["paid", true, "支付平台没有给出可以识别的答复，平台答复：“系统维护”"]);
  }
  for (const orderNo of [normal.order.orderNo, waiting]) {
    const { unconfirmed, unconfirmedReason } = await adminOrder(orderNo);
    assert.deepEqual([unconfirmed, unconfirmedReason], [false, null], "平台确认过的，以及还没有到账的");
  }
  assert.ok(!JSON.stringify((await readOrder(alice, signed.order.orderNo)).body).includes("nconfirmed"), "用户看不到");

  // 平台后来说没有收到钱：如实提示，标记保留
  signed.remote.status = 2;
  const refused = (await adminCheck(admin, signed.order.orderNo)).body;
  assert.deepEqual([refused.result, refused.order.unconfirmed], ["abnormal", true]);
  assert.match(refused.message, /已退款.*只凭通知的签名.*没有得到支付平台的确认.*调整余额.*备注写上订单号/);
  // 平台确认后标记去掉，积分没有再加
  signed.remote.status = 1;
  const before = queries().length;
  const confirmed = (await adminCheck(admin, signed.order.orderNo)).body;
  assert.deepEqual([confirmed.result, confirmed.message, confirmed.order.unconfirmed, confirmed.order.unconfirmedReason], ["paid", null, false, null]);
  assert.deepEqual([queries().length - before, queries().at(-1)?.query.trade_no, topups().length], [1, signed.remote.tradeNo, 2]);
  assert.equal((await list("unconfirmed")).total, 1);
  // 换了收款账户之后要到原平台去查：在现在的平台当然找不到，不能因此扣掉正常付款的积分
  run("UPDATE recharge_orders SET confirmed_at = NULL WHERE order_no = ?", signed.order.orderNo);
  const { next } = await switchMerchant();
  for (const { order } of [signed, vouched]) {
    const { message, result } = (await adminCheck(admin, order.orderNo)).body;
    assert.equal(result, "merchant_changed");
    assert.ok(message.includes(`请到原支付平台（商户号 ${defaultPid}，${gatewayUrl}）后台核对`) && /在现在的平台查不到不等于没有收款/.test(message), message);
  }
  assert.equal(next.requests.length, 0);
});

test("an admin asked to vouch for an order is told that the platform once said no", async () => {
  await configure();
  const { order, remote } = await openOrder();
  remote.status = 4;
  await goBack(mock.returnUrl(remote)); // 预授权没有扣成，平台明确否认过
  run("UPDATE recharge_events SET resolved_at = '2026-01-01', last_seen_at = '2026-12-24T01:02:03.000Z'"); // 标记处理过也要说
  breakQueries(); // 等到平台出故障时再来找管理员，而且填了另一种编号
  const first = await confirm(admin, order.orderNo, { tradeNo: "ALIPAY-1" });
  assert.equal(first.body.code, "cannot_verify");
  assert.ok(first.body.error.includes(`注意：支付平台曾经否认过这笔订单的付款：2026/12/24 09:02:03（北京时间），交易号 ${remote.tradeNo}：`), first.body.error);
  assert.match(first.body.error, /系统维护.*预授权/);
  const { body, status } = await vouch(admin, order.orderNo, { tradeNo: "ALIPAY-1" });
  assert.deepEqual([status, balance()], [200, 1000], "不拦，由管理员决定");
  assert.match(body.order.manual.reason, /没有给出可以识别的答复（支付平台曾经否认过.*预授权.*）$/);
  assert.match(body.order.unconfirmedReason, /预授权.*系统维护/);
  // 没有否认过的不提
  const { order: clean } = await openOrder();
  assert.ok(!(await confirm(admin, clean.orderNo, { tradeNo: "ALIPAY-2" })).body.error.includes("否认"));
});

test("vouching for an order keeps the warning that the key may be wrong", async () => {
  await configure({ gatewayUrl: "http://pay.example.com", merchantKey: otherKey }); // 密钥填错，又不能查单
  const { orderNo } = (await create(alice)).body.order;
  const params = mock.signed({ pid: defaultPid, trade_no: "T1", out_trade_no: orderNo, type: "alipay", name: "x", money: "10", trade_status: "TRADE_SUCCESS" });
  const notify = () => send(notifyRoute.GET, null, { url: `/api/pay/notify?${new URLSearchParams(params)}` });
  const settings = async () => (await saveSettings({ minAmount: "1" })).body.settings;
  await notify();
  assert.equal((await settings()).recentSignatureFailures, 1);
  assert.equal((await vouch(admin, orderNo, { tradeNo: "T1" })).status, 200);
  const { recentSignatureFailures, warnings } = await settings();
  assert.deepEqual([recentSignatureFailures, /验签失败/.test(warnings.join())], [1, true]);
  // 记录被清掉之后，平台重发的通知仍然按真实订单记录
  run("DELETE FROM recharge_events");
  await notify();
  assert.deepEqual((await events()).map(({ orderNo: number, reason }) => [reason, number]), [["order_bad_signature", orderNo]]);
  // 改对密钥、平台确认之后才清除
  await saveSettings({ merchantKey: defaultKey });
  assert.equal((await notify()).body, "success");
  // 签名有效说明密钥是对的，提醒不再需要；但这种网关查不了单，平台仍然没有确认收到钱
  const { manual, tradeNo, unconfirmed } = await adminOrder(orderNo);
  assert.deepEqual([(await events()).length, manual?.unverified, unconfirmed, tradeNo], [0, true, true, "T1"]);
});

test("vouching for an order of the previous account settles its late notice", async () => {
  await configure();
  const { order, remote } = await openOrder();
  await switchMerchant();
  await mock.notify(remote);
  assert.deepEqual((await events()).map(({ reason }) => reason), ["merchant_changed"]);
  await vouch(admin, order.orderNo, { tradeNo: remote.tradeNo });
  assert.deepEqual(await events(), []);
});

test("money that arrived but cannot be credited has a way out that never credits twice", async () => {
  await configure();
  const { order, remote } = await openOrder();
  for (const query of [
    { code: 1, status: 1, out_trade_no: order.orderNo, trade_no: remote.tradeNo, pid: defaultPid, money: "10.03" },
    { code: 1, status: 2, out_trade_no: order.orderNo, trade_no: remote.tradeNo, pid: defaultPid, money: "10" }, // 部分退款也写成已退款
  ]) {
    mock.setControl({ query });
    const refused = await vouch(admin, order.orderNo, { tradeNo: remote.tradeNo });
    assert.ok(refused.status === 409 && /先“作废”这笔订单，再用“调整余额”补，备注写上订单号/.test(refused.body.error), refused.body.error);
    assert.match((await adminCheck(admin, order.orderNo)).body.message, /先“作废”这笔订单，再用“调整余额”补/);
  }
  mock.setControl({});
  await voidOrder(admin, order.orderNo, "金额不符，改用调整余额");
  db.adjustUserBalance({ userId: alice, amount: 1003, note: `订单 ${order.orderNo}`, actorId: admin });
  assert.equal((await mock.notify(remote)).text, "success");
  assert.deepEqual([balance(), (await events("status=open")).map(({ reason }) => reason).includes("voided_payment")], [1003, true]);
});

test("an order that was made up for by hand is not credited or made up for again without a warning", async () => {
  await configure();
  const { order, remote } = await openOrder();
  const messages = async () => [(await adminCheck(admin, order.orderNo)).body.message, (await confirm(admin, order.orderNo, { tradeNo: remote.tradeNo })).body.error];
  breakQueries();
  for (const text of await messages()) assert.ok(!text.includes("积分流水"), "没有补过时不提");
  db.adjustUserBalance({ userId: alice, amount: 1000, note: `先补上 ${order.orderNo}`, actorId: admin }); // 应当先作废，但没有
  for (const text of await messages()) {
    assert.match(text, /系统维护.*注意：这笔订单没有到账；.*增加了 1000，合计给了用户 1000 积分。已经为这笔付款补过积分的，不要再入账，请“作废”这笔订单/);
  }
  // 平台明确拒绝时给的出路，也不能再叫人补一次
  mock.setControl({ query: { code: 1, status: 1, out_trade_no: order.orderNo, trade_no: remote.tradeNo, pid: defaultPid, money: "10.03" } });
  for (const text of await messages()) assert.ok(/已经补过积分，不要再补，也不要再退款。请先“作废”这笔订单/.test(text) && !text.includes("再用“调整余额”补"), text);
});

test("for an order of the previous account, every message names the platform to look at", async () => {
  await configure();
  const { order } = await openOrder();
  await switchMerchant();
  const platform = `请到原支付平台（商户号 ${defaultPid}，${gatewayUrl}）后台`;
  const { message, result } = (await adminCheck(admin, order.orderNo)).body;
  assert.ok(result === "merchant_changed" && message.includes(`${platform}核对，确认收款后使用“线下核实入账”`), message);
  const { code, error } = (await confirm(admin, order.orderNo, { tradeNo: "T-1" })).body;
  assert.ok(code === "cannot_verify" && error.includes(`${platform}核实`), error);
});

test("continuing to pay is safe only after asking: an old platform would take the money twice", async () => {
  const legacy = await legacyPlatform();
  const { order } = (await create(alice)).body;
  await fetch(order.payUrl);
  legacy.rows[0].status = 1; // 付过了，通知丢失，用户关掉了页面
  const listed = (await readOrder(alice, order.orderNo)).body.order;
  assert.ok(listed.status === "pending" && listed.payUrl, "本站还不知道，因此界面不能直接用这个地址");
  const { body } = await check(alice, order.orderNo);
  assert.deepEqual([body.result, body.order.status, body.order.payUrl, balance(), legacy.rows.length], ["paid", "paid", null, 1000, 1]);
});

test("an order of a deleted user cannot be confirmed", async () => {
  await configure();
  const { order } = await openOrder();
  breakQueries();
  db.deleteUser(alice);
  const { body, status } = await vouch(admin, order.orderNo, { tradeNo: "T" });
  assert.deepEqual([status, body.code], [409, "user_missing"]);
  assert.equal(db.getDb().prepare("SELECT COUNT(*) AS n FROM credit_ledger WHERE recharge_order_no IS NOT NULL").get()?.n, 0);
});

test("the query before confirming has its own slot, but is never skipped when that is taken too", async () => {
  await configure();
  const { order, remote } = await openOrder();
  remote.status = 1;
  const occupy = (count: number) => {
    run("DELETE FROM recharge_queries");
    for (let index = 0; index < count; index += 1) run("INSERT INTO recharge_queries (id, order_no, started_at) VALUES (?, 'x', ?)", `busy${index}`, new Date().toISOString());
  };
  occupy(queryLimits.confirm.concurrent);
  for (const attempt of [confirm, vouch]) assert.deepEqual((await attempt(admin, order.orderNo, { tradeNo: "T" })).status, 429, "问不过来时也不能跳过");
  assert.equal(balance(), 0);
  // 用户和管理员的核对最多占到这里
  occupy(queryLimits.admin.concurrent);
  assert.equal((await adminCheck(admin, order.orderNo)).body.result, "throttled");
  assert.equal((await confirm(admin, order.orderNo, { tradeNo: "T" })).body.order.paidVia, "admin");
});

test("a login that hammers the re-check button runs out without affecting other logins", async () => {
  await configure();
  const { order } = await openOrder();
  const { POST } = await import("../app/api/admin/recharge/orders/[orderNo]/check/route");
  const checkWith = async (session: string) => (await send(POST, admin, { method: "POST", params: { orderNo: order.orderNo }, session })).body.result;
  const stolen = createUserSession(admin).token;
  const results: string[] = [];
  for (let index = 0; index < 25; index += 1) results.push(await checkWith(stolen));
  assert.deepEqual([results.filter((result) => result === "unpaid").length, results.at(-1), queries().length], [20, "throttled", 20]);
  assert.equal(await checkWith(createUserSession(admin).token), "unpaid");
});

// ---- 作废 ----

test("a login ended elsewhere during the query is told to log in, not that the password was wrong", async () => {
  const slow = await listen(createServer((_, response) => {
    db.deleteOtherSessions(admin, "none"); // 查单期间在别处点了“退出其他登录”
    response.end("{}");
  }));
  await configure({ gatewayUrl: slow });
  const { orderNo } = (await create(alice)).body.order;
  const { body, status } = await vouch(admin, orderNo, { tradeNo: "T-1" });
  assert.deepEqual([status, body.code, balance()], [401, "login_required", 0]);
});

test("a voided order is never credited, not by a late notice, a check, a return or an admin", async () => {
  await configure();
  const { order, remote } = await openOrder();
  assert.equal((await voidOrder(admin, order.orderNo, " ")).status, 400, "必须写原因");
  assert.equal((await voidOrder(admin, "1".repeat(32))).status, 404);
  const { body, status } = await voidOrder(admin, order.orderNo, "用户付错金额，已在平台退款");
  assert.deepEqual([status, body.order.status, body.order.voided.reason, body.order.voided.actorEmail], [200, "voided", "用户付错金额，已在平台退款", "admin@example.test"]);
  assert.equal((await voidOrder(admin, order.orderNo)).body.code, "order_voided");

  // 平台给已退款的订单重发“付款成功”
  remote.status = 2;
  for (let index = 0; index < 2; index += 1) assert.equal((await mock.notify(remote)).text, "success", "回复 success，平台才会停止重发");
  assert.deepEqual((await events()).map(({ category, reason, userEmail, verified }) => [category, reason, verified, userEmail]), [["action", "voided_payment", true, "alice@example.test"]]);
  assert.deepEqual([(await check(alice, order.orderNo)).body.result, (await adminCheck(admin, order.orderNo)).body.result], ["voided", "voided"]);
  assert.equal(queries().length, 0, "作废的订单不再向平台查询");
  await goBack(mock.returnUrl(remote));
  breakQueries();
  assert.equal((await vouch(admin, order.orderNo, { tradeNo: remote.tradeNo })).body.code, "order_voided");
  assert.deepEqual([balance(), topups().length], [0, 0]);
  assert.throws(() => run("UPDATE recharge_orders SET status = 'paid' WHERE order_no = ?", order.orderNo), /CHECK constraint/);

  // 用户看到已作废、不能再付，也不占“未付款订单”的数量；看不到原因
  const own = (await readOrder(alice, order.orderNo)).body.order;
  assert.deepEqual([own.status, own.payUrl, JSON.stringify(own).includes("付错金额")], ["voided", null, false]);
  for (let index = 0; index < 4; index += 1) {
    const { orderNo } = (await create(alice)).body.order;
    run("UPDATE recharge_orders SET created_at = '2026-01-01T00:00:00.000Z' WHERE order_no = ?", orderNo); // 避开每分钟的下单次数
  }
  assert.equal((await create(alice)).status, 201, "第 5 笔未付款的订单");
  assert.equal((await create(alice)).body.code, "too_many_pending");
  run("DELETE FROM recharge_orders WHERE voided_at IS NULL");
  const list = async (query: string) => (await send(adminOrdersRoute.GET, admin, { url: `/?${query}` })).body.total;
  assert.deepEqual([await list("status=voided"), await list("status=unpaid"), await list("status=pending"), await list("status=expired")], [1, 0, 0, 0]);
});

test("a paid order cannot be voided, and an order voided during a query stays uncredited", async () => {
  await configure();
  const paid = await openOrder();
  await mock.notify(paid.remote);
  const refused = await voidOrder(admin, paid.order.orderNo);
  assert.deepEqual([refused.status, refused.body.code, /需要退款时，先扣回积分.*扣回 1000 积分，备注写上订单号.*“已扣回”/.test(refused.body.error)], [409, "already_paid", true]);

  let orderNo = "";
  const slow = await listen(createServer((_, response) => {
    void voidOrder(admin, orderNo).then(() => response.end(JSON.stringify({ code: 1, status: 1, out_trade_no: orderNo, pid: defaultPid, money: "10", trade_no: "T1" })));
  }));
  await saveSettings({ gatewayUrl: slow, merchantKey: defaultKey });
  orderNo = (await create(alice)).body.order.orderNo;
  assert.equal((await confirm(admin, orderNo, { tradeNo: "T1" })).body.code, "order_voided");
  assert.deepEqual([balance(), (await events()).map(({ reason }) => reason)], [1000, ["voided_payment"]]);
});

test("a notice that arrives while the platform answers 'unpaid' wins", async () => {
  let orderNo = "";
  let onQuery: () => Promise<unknown> = async () => undefined;
  let isPaid = false;
  // 先回答“未付款”的那一次，答复还没有送到，用户就付了款，平台随即发来通知
  const slow = await listen(createServer((_, response) => {
    if (isPaid) return void response.end(`{"code":1,"status":1,"out_trade_no":"${orderNo}","trade_no":"T${orderNo}","money":"10"}`);
    void onQuery().then(() => response.end(`{"code":1,"status":0,"out_trade_no":"${orderNo}"}`));
  }));
  await configure({ gatewayUrl: slow });
  const settle = () => {
    isPaid = true;
    const params = mock.signed({ pid: defaultPid, trade_no: `T${orderNo}`, out_trade_no: orderNo, type: "alipay", name: "x", money: "10", trade_status: "TRADE_SUCCESS" });
    return send(notifyRoute.GET, null, { url: `/api/pay/notify?${new URLSearchParams(params)}` });
  };
  onQuery = settle;
  orderNo = (await create(alice)).body.order.orderNo;
  const { body } = await check(alice, orderNo);
  assert.deepEqual([body.result, body.order.status, balance()], ["paid", "paid", 1000]);
  // 管理员核对时也一样
  isPaid = false;
  orderNo = (await create(alice)).body.order.orderNo;
  const seen = (await adminCheck(admin, orderNo)).body;
  assert.deepEqual([seen.result, seen.message, seen.order.unconfirmed], ["paid", null, false]);
  // 线下核实时也一样：返回已到账的订单，不留下“未经平台核对”的记录
  isPaid = false;
  orderNo = (await create(alice)).body.order.orderNo;
  const confirmed = await vouch(admin, orderNo, { tradeNo: "ALIPAY-1" });
  assert.deepEqual([confirmed.body.order.paidVia, confirmed.body.order.manual, balance()], ["notify", null, 3000]);
});

test("a payment credited on its signature alone while someone is checking is not called unpaid", async () => {
  let orderNo = "";
  let asked = 0;
  // 第一次（用户或管理员的核对）回答未付款；期间通知到达，而它的查单得到的是故障
  const platform = await listen(createServer((_, response) => {
    asked += 1;
    if (asked > 1) return void response.writeHead(500).end();
    const params = mock.signed({ pid: defaultPid, trade_no: `T${orderNo}`, out_trade_no: orderNo, type: "alipay", name: "x", money: "10", trade_status: "TRADE_SUCCESS" });
    void send(notifyRoute.GET, null, { url: `/api/pay/notify?${new URLSearchParams(params)}` }).then(() => response.end(`{"code":1,"status":0,"out_trade_no":"${orderNo}"}`));
  }));
  await configure({ gatewayUrl: platform });
  orderNo = (await create(alice)).body.order.orderNo;
  const { body } = await check(alice, orderNo);
  assert.deepEqual([body.result, body.message, body.order.status], ["paid", null, "paid"]);
  assert.equal((await adminOrder(orderNo)).unconfirmed, true, "管理员看得到平台没有确认");
  asked = 0;
  orderNo = (await create(alice)).body.order.orderNo;
  const { order } = (await vouch(admin, orderNo, { tradeNo: "ALIPAY-1" })).body;
  assert.deepEqual([order.paidVia, order.manual, order.unconfirmed, balance()], ["notify", null, true, 2000]);
});

test("the operator is checked again after the password, inside the write", async () => {
  await configure();
  const { order } = await openOrder();
  breakQueries();
  const { exec } = DatabaseSync.prototype;
  let writes = 0;
  // 前面几次写事务是占用和释放查单名额（各两次），第五次才是入账
  DatabaseSync.prototype.exec = function (sql: string) {
    if (sql === "BEGIN IMMEDIATE" && (writes += 1) === 5) {
      exec.call(db.getDb(), `UPDATE users SET role = 'member' WHERE id = '${admin}'`);
    }
    return exec.call(this, sql);
  };
  try {
    const { body, status } = await vouch(admin, order.orderNo, { tradeNo: "T" });
    assert.deepEqual([status, body.code, writes], [403, "forbidden", 5]);
  } finally {
    DatabaseSync.prototype.exec = exec;
  }
  assert.equal(balance(), 0);
});
