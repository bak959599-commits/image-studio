// 管理员照着提示处理异常记录和已到账的订单：提示要与订单现在的状态相符，照做一遍之后不会再叫人重复扣积分或重复退款。
import { test } from "node:test";
import assert from "node:assert/strict";
import * as adminResolveRoute from "../app/api/admin/recharge/events/[id]/resolve/route";
import * as adminOrdersRoute from "../app/api/admin/recharge/orders/route";
import * as adminCreditsRoute from "../app/api/admin/users/[id]/credits/route";
import * as db from "../lib/db";
import { rechargeActionReasons } from "../lib/recharge-types";
import type { AdminRechargeOrder, RechargeEvent } from "../lib/recharge-types";
import { defaultPid } from "../scripts/mock-epay-gateway.mjs";
import {
  admin, adminCheck, adminOrder, alice, balance, breakQueries, configure, create, events, goBack, later, legacyPlatform, mock, openOrder, payAgain, readOrder, replay, review, run,
  send, switchMerchant, voidOrder, vouch,
} from "./fixtures/recharge-harness";

const adjust = async (amount: number, note: string) =>
  assert.equal((await send(adminCreditsRoute.POST, admin, { method: "POST", params: { id: alice }, body: { amount, note } })).status, 200);
const recheck = async (orderNo: string) => (await adminCheck(admin, orderNo)).body as { result: string; message: string | null; order: AdminRechargeOrder };
const listed = async (status: string): Promise<string[]> =>
  (await send(adminOrdersRoute.GET, admin, { url: `/?status=${status}` })).body.orders.map(({ orderNo }: AdminRechargeOrder) => orderNo);
const eventFor = async (reason: string, orderNo?: string): Promise<RechargeEvent & { advice: string }> => {
  const event = (await events()).find((item) => item.reason === reason && (!orderNo || item.orderNo === orderNo));
  assert.ok(event?.advice, `没有 ${reason}，或没有处理办法`);
  return event as RechargeEvent & { advice: string };
};

// ---- 扣回积分 ----

test("credits taken back once are not asked for again", async () => {
  await configure();
  const { order, remote } = await openOrder();
  await openOrder().then((other) => mock.notify(other.remote)); // 用户还有别的余额，因此多扣一次也会成功
  await mock.notify(remote);
  remote.status = 2; // 在平台退了款
  assert.match((await recheck(order.orderNo)).message ?? "", /已退款.*用“调整余额”扣回 1000 积分，备注写上订单号，再把这笔订单标记为“已扣回”。之前扣过、只是备注没有写订单号的，不要再扣/);
  // 照着提示扣了，但忘记标记：从积分流水里也看得出来
  await adjust(-1000, `平台退款 ${order.orderNo}`);
  const deducted = (await recheck(order.orderNo)).message ?? "";
  assert.ok(/扣减了 1000，合计还留给用户 0 积分。积分已经全部扣回，不要再扣。请把这笔订单标记为“已扣回”$/.test(deducted) && !deducted.includes("用“调整余额”扣回"), deducted);
  // 作废时的说明同样知道已经扣过
  assert.match((await voidOrder(admin, order.orderNo)).body.error, /已经到账，不能作废.*已经全部扣回，不要再扣.*钱还没有退的，在支付平台退款$/);
  // 标记之后，不论备注怎么写都看得到是谁处理的
  const marked = await review(admin, order.orderNo, { result: "reclaimed", note: "已在平台退款" });
  assert.deepEqual([marked.status, marked.body.order.review.result, marked.body.order.review.note, marked.body.order.review.actorEmail], [200, "reclaimed", "已在平台退款", "admin@example.test"]);
  run("UPDATE credit_ledger SET note = 'x' WHERE balance_delta < 0");
  assert.match((await recheck(order.orderNo)).message ?? "", /admin于 .*（北京时间）标记为“已扣回”，备注：“已在平台退款”。已经标记为“已扣回”，不要再扣$/);
  // 只是记录：没有再动积分，也不改变订单本身
  assert.deepEqual([balance(), (await adminOrder(order.orderNo)).status, (await adminOrder(order.orderNo)).unconfirmed], [1000, "paid", false]);
  // 扣错了再补回来，就不再算扣过
  await review(admin, order.orderNo, { result: "received" });
  await adjust(-300, order.orderNo);
  await adjust(300, `更正 ${order.orderNo}`);
  assert.match((await recheck(order.orderNo)).message ?? "", /扣减了 300，合计还留给用户 1000 积分；admin于 .*标记为“已核实收款”。.*用“调整余额”扣回 1000 积分/);
});

test("orders the platform cannot confirm leave the to-do list once an admin has looked into them", async () => {
  await configure({ gatewayUrl: "http://pay.example.com" }); // 不能查单：正常付款也全部是“平台未确认”
  const orders: string[] = [];
  for (let index = 0; index < 3; index += 1) {
    const { order } = (await create(alice)).body;
    const params = mock.signed({ pid: defaultPid, trade_no: `T${index}`, out_trade_no: order.orderNo, type: "alipay", name: "x", money: "10", trade_status: "TRADE_SUCCESS" });
    assert.equal((await replay(`https://x.test/?${new URLSearchParams(params)}`)).body, "success");
    orders.push(order.orderNo);
  }
  const [received, reclaimed, untouched] = orders;
  assert.deepEqual((await listed("unreviewed")).sort(), [...orders].sort());
  await review(admin, received, { result: "received" });
  await review(admin, reclaimed, { result: "reclaimed", note: "平台没有这笔" });
  assert.deepEqual([await listed("unreviewed"), (await listed("unconfirmed")).length], [[untouched], 3], "标记不等于平台确认");
  const { review: seen, unconfirmed } = await adminOrder(received);
  assert.deepEqual([seen?.result, seen?.note, unconfirmed, (await adminOrder(untouched)).review], ["received", "", true, null]);
  assert.ok(!JSON.stringify((await readOrder(alice, reclaimed)).body).includes("review"), "用户看不到");
});

test("only credited orders can be marked, with one of two conclusions, and the last one counts", async () => {
  await configure();
  const [paid, waiting] = [await openOrder(), await openOrder()];
  await mock.notify(paid.remote);
  const answers = [
    await review(admin, waiting.order.orderNo, { result: "received" }), await review(admin, "1".repeat(32), { result: "received" }),
    await review(admin, paid.order.orderNo, {}), await review(admin, paid.order.orderNo, { result: "paid" }),
    await review(admin, paid.order.orderNo, { result: "received", note: "x".repeat(201) }), await review(admin, paid.order.orderNo, { result: "received", credits: 1 }),
  ];
  assert.deepEqual(answers.map(({ body, status }) => [status, body.code]), [[409, "not_paid"], [404, "order_not_found"], [400, undefined], [400, undefined], [400, undefined], [400, undefined]]);
  assert.equal((await adminOrder(paid.order.orderNo)).review, null);
  await review(admin, paid.order.orderNo, { result: "reclaimed", note: "点错了" });
  await review(admin, paid.order.orderNo, { result: "received", note: "以这次为准" });
  assert.deepEqual([(await adminOrder(paid.order.orderNo)).review?.result, (await adminOrder(paid.order.orderNo)).review?.note, balance()], ["received", "以这次为准", 1000]);
  // 作废后的订单同样没有到账
  await voidOrder(admin, waiting.order.orderNo);
  assert.equal((await review(admin, waiting.order.orderNo, { result: "reclaimed" })).body.code, "not_paid");
});

test("a payment that really arrives after the credits were taken back is not lost in silence", async () => {
  await configure();
  for (const how of ["标记", "只扣了积分"]) {
    const { order, remote } = await openOrder();
    breakQueries();
    remote.status = 4;
    await replay(mock.returnUrl(remote)); // 平台故障时只凭签名到账
    mock.setControl({});
    await adjust(-1000, `没有收到钱 ${order.orderNo}`);
    if (how === "标记") await review(admin, order.orderNo, { result: "reclaimed" });
    remote.status = 1;
    assert.equal((await later(6_000, () => mock.notify(remote))).text, "success");
    const { advice, category } = await eventFor("reclaimed_payment", order.orderNo);
    assert.deepEqual([category, balance(), (await adminOrder(order.orderNo)).unconfirmed], ["action", 0, false], how);
    assert.match(advice, /积分扣回之后，支付平台又确认收到了钱.*用“调整余额”补回 1000 积分（实际扣掉的数），备注写上订单号/);
    // 平台已付款时，重新核对的提示也要说积分还没有补
    const { message, result } = await recheck(order.orderNo);
    assert.deepEqual([result, /确认收到了这笔钱.*确认没有退过款.*用“调整余额”补回 1000 积分/.test(message ?? "")], ["paid", true], message ?? "");
    await adjust(1000, `补回 ${order.orderNo}`);
    assert.match((await eventFor("reclaimed_payment", order.orderNo)).advice, /积分已经补回|积分没有扣回，不用补/, "补回之后不再叫人补");
    await review(admin, order.orderNo, { result: "received" });
    assert.match((await eventFor("reclaimed_payment", order.orderNo)).advice, /已经标记为“已核实收款”，不要再补。然后把这条记录标记为已处理即可/);
    assert.equal((await recheck(order.orderNo)).message, null);
    await adjust(-1000, "清零");
  }
});

test("of two payments for one order, refunding the credited one does not write off the other", async () => {
  await configure();
  const { order, remote } = await openOrder();
  await mock.notify(remote);
  await payAgain(remote);
  const { advice, otherTradeNo, tradeNo } = await eventFor("duplicate_payment");
  assert.deepEqual([tradeNo, otherTradeNo], ["SECOND", remote.tradeNo]);
  assert.ok(advice.includes(`不要退到账的 ${remote.tradeNo}`), advice);
  // 管理员却按全额退款处理：扣回、标记，然后退掉了到账的那一笔
  await adjust(-1000, `退款 ${order.orderNo}`);
  await review(admin, order.orderNo, { result: "reclaimed" });
  remote.status = 2;
  assert.match((await recheck(order.orderNo)).message ?? "", /已退款.*别的交易号（SECOND），也要核对：只要有一笔已付款、没有退款，就不要再扣积分，用户付了钱而没有得到全部积分.*补回扣掉的 1000 积分.*或者在支付平台退款.*不要再扣$/);
  assert.match((await eventFor("duplicate_payment")).advice, /都已经退款的，把这条记录标记为已处理即可；还有一笔没有退的，二选一，只能做一样：把它在支付平台退款；或者用“调整余额”补回 1000 积分/);
  // 选择补回：做完之后两处都不再叫人补或扣
  await adjust(1000, `第二笔换成积分 ${order.orderNo}`);
  await review(admin, order.orderNo, { result: "received", note: "第二笔有效" });
  assert.match((await recheck(order.orderNo)).message ?? "", /备注：“第二笔有效”.*别的交易号（SECOND），也要核对：只要有一笔已付款、没有退款，用户就付过钱，不要扣积分/);
  assert.ok(!(await eventFor("duplicate_payment")).advice.includes("补回 "));
  assert.equal(balance(), 1000);
});

// ---- 平台否认 ----

test("a denial says whether the credited payment is the one in doubt", async () => {
  const legacy = await legacyPlatform();
  const twoRows = async () => {
    const { order } = (await create(alice)).body;
    await fetch(order.payUrl);
    await fetch(order.payUrl);
    const [first, second] = legacy.rows.slice(-2);
    return { orderNo: order.orderNo as string, first, second };
  };
  const deny = async (row: { status: number }, action: () => Promise<unknown>) => {
    row.status = 4;
    await later(6_000, action);
  };

  // 到账的那笔由平台确认过，被否认的是另一笔
  const confirmed = await twoRows();
  await legacy.notify(confirmed.first);
  await deny(confirmed.second, () => replay(legacy.returnUrl(confirmed.second)));
  let event = await eventFor("platform_denied", confirmed.orderNo);
  assert.deepEqual(event.order, { status: "paid", unconfirmed: false, tradeNo: confirmed.first.tradeNo, isCredited: false });
  assert.ok(event.advice.includes(`到账的那笔（交易号 ${confirmed.first.tradeNo}）已经由支付平台确认`) && /不要扣积分.*标记为已处理/.test(event.advice), event.advice);
  const fine = await recheck(confirmed.orderNo);
  assert.deepEqual([fine.result, fine.message, balance()], ["paid", null, 1000]);

  // 到账的那笔只凭签名，被否认的仍然是另一笔：不能因为“平台未确认”就认定白送了积分
  const signed = await twoRows();
  legacy.setControl({ query: { code: -9, msg: "系统维护" } });
  await legacy.notify(signed.first);
  legacy.setControl({});
  await deny(signed.second, () => replay(legacy.returnUrl(signed.second)));
  event = await eventFor("platform_denied", signed.orderNo);
  assert.deepEqual([event.order?.unconfirmed, event.order?.isCredited], [true, false]);
  assert.ok(event.advice.includes(`另一笔交易，但到账的那笔（交易号 ${signed.first.tradeNo}）也还没有得到支付平台的确认，先不要扣积分`) && /重新核对/.test(event.advice), event.advice);
  assert.deepEqual([(await recheck(signed.orderNo)).result, (await adminOrder(signed.orderNo)).unconfirmed], ["paid", false]);
  assert.match((await eventFor("platform_denied", signed.orderNo)).advice, /已经由支付平台确认，不受影响，不要扣积分/, "核对之后提示随之改变");

  // 到账的就是被否认的这一笔
  const bad = await twoRows();
  legacy.setControl({ query: { code: -9, msg: "系统维护" } });
  await legacy.notify(bad.first);
  legacy.setControl({});
  await deny(bad.first, () => replay(legacy.returnUrl(bad.first)));
  event = await eventFor("platform_denied", bad.orderNo);
  assert.equal(event.order?.isCredited, true);
  assert.match(event.advice, /被否认的就是到账的那笔交易，先不要扣积分。请对这笔订单点“重新核对”/);
  assert.match((await recheck(bad.orderNo)).message ?? "", /预授权.*扣回 1000 积分/);
  await review(admin, bad.orderNo, { result: "reclaimed" });
  assert.match((await eventFor("platform_denied", bad.orderNo)).advice, /已经标记为“已扣回”，不要再扣.*把这条记录标记为已处理即可/);

  // 担保时填的可能是支付宝的流水号，与平台的编号无法比较
  const vouched = await twoRows();
  legacy.setControl({ query: { code: -9, msg: "系统维护" } });
  await vouch(admin, vouched.orderNo, { tradeNo: "ALIPAY-9" });
  legacy.setControl({});
  await deny(vouched.first, () => replay(legacy.returnUrl(vouched.first)));
  event = await eventFor("platform_denied", vouched.orderNo);
  assert.deepEqual([event.order?.isCredited, event.order?.unconfirmed], [null, true]);
  assert.match(event.advice, /不能确定.*先不要扣积分/);
  // 之后收到的签名补上了平台的编号，但担保的是哪一笔仍然不知道；填的就是平台的编号时才能确定
  run("UPDATE recharge_orders SET trade_no = ? WHERE order_no = ?", vouched.first.tradeNo, vouched.orderNo);
  assert.equal((await eventFor("platform_denied", vouched.orderNo)).order?.isCredited, null);
  run("UPDATE recharge_orders SET manual_trade_no = ? WHERE order_no = ?", vouched.first.tradeNo, vouched.orderNo);
  assert.equal((await eventFor("platform_denied", vouched.orderNo)).order?.isCredited, true);

  // 还没有到账
  const pending = await twoRows();
  await deny(pending.first, () => goBack(legacy.returnUrl(pending.first)));
  event = await eventFor("platform_denied", pending.orderNo);
  assert.deepEqual([event.order?.status, event.order?.isCredited], ["pending", null]);
  assert.match(event.advice, /没有加积分.*没有收到钱或已经退款的，把这条记录标记为已处理即可/);
});

// ---- 其他记录 ----

const signedNotice = (orderNo: string, extra: object = {}) =>
  replay(`https://x.test/?${new URLSearchParams(mock.signed({ pid: defaultPid, trade_no: "T1", out_trade_no: orderNo, type: "alipay", name: "x", money: "10", trade_status: "TRADE_SUCCESS", ...extra }))}`);

test("records that were never checked with the platform start by asking to check", async () => {
  await configure();
  await signedNotice("9".repeat(32)); // 订单已被清理
  const missing = await eventFor("order_not_found");
  assert.equal(missing.order, null);
  const { order } = await openOrder();
  await signedNotice(order.orderNo, { money: "1" });
  const mismatch = await eventFor("amount_mismatch");
  assert.match(mismatch.advice, /没有入账.*先“作废”这笔订单.*备注写上订单号/);
  await voidOrder(admin, order.orderNo);
  assert.ok(!(await eventFor("amount_mismatch")).advice.includes("先“作废”"), "已经作废的不用再作废");
  await signedNotice(order.orderNo);
  assert.match((await eventFor("voided_payment")).advice, /没有加积分.*确实收到了的，二选一，只能做一样：在支付平台退款，或者用“调整余额”补 1000 积分/);
  const { order: orphan } = await openOrder();
  db.deleteUser(alice);
  await signedNotice(orphan.orderNo, { trade_no: "T2" });
  const lost = await eventFor("user_missing");
  for (const { advice } of [missing, lost]) assert.match(advice, /没有向支付平台核对过，不代表收到了钱。先到支付平台后台按订单号和交易号查，确认真的收到了钱/);
  assert.match(mismatch.advice, /先到支付平台后台按订单号和交易号查，确认真的收到了钱/);
  // 处理过的不再提示
  const { body } = await send(adminResolveRoute.POST, admin, { method: "POST", params: { id: missing.id } });
  assert.deepEqual([body.event.advice, body.event.order], [null, null]);
});

test("a different amount found on an order that was vouched for is settled by the difference, not by voiding", async () => {
  await configure();
  const { order, remote } = await openOrder();
  breakQueries();
  await vouch(admin, order.orderNo, { tradeNo: "ALIPAY-1" });
  mock.setControl({ query: { code: 1, status: 1, out_trade_no: order.orderNo, trade_no: remote.tradeNo, pid: defaultPid, money: "1" } });
  assert.equal((await recheck(order.orderNo)).result, "mismatch");
  const { advice, order: current } = await eventFor("amount_mismatch");
  assert.deepEqual([current?.status, current?.unconfirmed], ["paid", true]);
  assert.ok(/已经到账，不能作废。订单是 10.00 元，付款记录里是 1 元，相当于 100 积分.*扣回 900 积分，备注写上订单号，使合计等于 100/.test(advice) && !advice.includes("先“作废”"), advice);
  assert.equal((await voidOrder(admin, order.orderNo)).body.code, "already_paid");
});

test("every kind of record that needs an admin says what to do, the rest say nothing", async () => {
  await configure();
  const { order, remote } = await openOrder();
  await mock.notify(remote);
  for (const reason of [...rechargeActionReasons, "bad_signature"]) {
    run(
      "INSERT INTO recharge_events (id, fingerprint, category, reason, source, verified, order_no, trade_no, amount, merchant_id, trade_status, related_order_no, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, 'notify', 1, ?, 'X', '10', '1001', '', 'OTHER', '2026-01-01', '2026-01-01')",
      reason, reason, reason === "bad_signature" ? "info" : "action", reason, order.orderNo,
    );
  }
  const all = await events("pageSize=50");
  const advice = new Map(all.map((event) => [event.reason, event.advice]));
  assert.equal(advice.get("bad_signature"), null);
  const texts = rechargeActionReasons.map((reason) => advice.get(reason) ?? "");
  assert.ok(texts.every((text) => text.length > 20 && !/undefined|null/.test(text)), texts.join("\n"));
  assert.equal(new Set(texts).size, texts.length, "每一种的说法都不同");
  assert.ok(advice.get("trade_no_reused")?.includes("订单 OTHER") && advice.get("duplicate_payment")?.includes(`${remote.tradeNo} 和 X`));
});

test("a payment for an order of the previous account points to that platform", async () => {
  await configure();
  const [waiting, paid] = [await openOrder(), await openOrder()];
  await mock.notify(paid.remote);
  await switchMerchant();
  await mock.notify(waiting.remote); // 原平台用原来的密钥签名
  const { advice, order } = await eventFor("merchant_changed", waiting.order.orderNo);
  assert.equal(order?.status, "pending");
  assert.ok(advice.includes(`原支付平台（商户号 ${defaultPid}，`) && /确认收款后用“线下核实入账”/.test(advice), advice);
});
