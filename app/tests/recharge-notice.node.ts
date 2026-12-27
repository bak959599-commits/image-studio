// 平台的通知和付款后跳回：两者的参数和签名完全相同，因此签名有效也要先问平台，确认收到了钱才入账。
import { createServer } from "node:http";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as notifyRoute from "../app/api/pay/notify/route";
import * as returnRoute from "../app/api/pay/return/route";
import * as db from "../lib/db";
import { canQueryGateway, epay } from "../lib/epay";
import { noticeLimits } from "../lib/recharge-check";
import { defaultKey, defaultPid } from "../scripts/mock-epay-gateway.mjs";
import {
  adminCheck, adminOrder, age, alice, balance, breakQueries, check, configure, create, events, goBack, later, legacyPlatform, listen, mock, openOrder, queries, readOrder, replay, run,
  saveSettings, send, topups, voidOrder, vouch, admin,
} from "./fixtures/recharge-harness";

const signedNotice = (orderNo: string, tradeNo = "T1") =>
  new URLSearchParams(mock.signed({ pid: defaultPid, trade_no: tradeNo, out_trade_no: orderNo, type: "alipay", name: "x", money: "10", trade_status: "TRADE_SUCCESS" }));
const reasons = async () => (await events()).map(({ reason }) => reason);

// ---- 没有收到钱 ----

test("a signed return address sent to the notice address credits nothing unless the platform has the money", async () => {
  await configure();
  for (const [status, words] of [[4, "预授权"], [3, "已冻结"], [2, "已退款"], [0, "未付款"]] as const) {
    const { order, remote } = await openOrder();
    remote.status = status;
    const url = mock.returnUrl(remote);
    await goBack(url);
    assert.deepEqual([(await replay(url)).body, balance()], ["fail", 0], `status ${status}`);
    // 用表单再发一次；关闭充值、过了很久之后再发，都一样
    const posted = await send(notifyRoute.POST, null, { method: "POST", raw: new URL(url).search.slice(1), headers: { "content-type": "application/x-www-form-urlencoded" } });
    assert.equal(posted.body, "fail");
    age(order.orderNo, 60);
    await saveSettings({ enabled: false });
    assert.equal((await later(6_000, () => replay(url))).body, "fail");
    await saveSettings({ enabled: true });
    assert.deepEqual([balance(), (await readOrder(alice, order.orderNo)).body.order.status], [0, "expired"]);
    const [event, ...others] = (await events()).filter(({ orderNo }) => orderNo === order.orderNo);
    assert.deepEqual([event.category, event.reason, event.verified, event.userEmail, others.length], ["action", "platform_denied", true, "alice@example.test", 0]);
    assert.ok(event.detail?.includes(words), event.detail ?? "");
  }
});

test("waiting for the platform to break down does not help once it has said no", async () => {
  await configure();
  const { order, remote } = await openOrder();
  remote.status = 4;
  const url = mock.returnUrl(remote);
  await goBack(url); // 从跳回地址问出来的否认同样算数
  breakQueries();
  for (let index = 1; index <= 3; index += 1) assert.equal((await later(index * 6_000, () => replay(url))).body, "fail");
  assert.equal(balance(), 0);
  // 管理员标记已处理之后也一样
  run("UPDATE recharge_events SET resolved_at = '2026-01-01'");
  assert.equal((await later(30_000, () => replay(url))).body, "fail");
  // 后来真的扣到了款：平台发来的通知照常到账
  mock.setControl({});
  run("UPDATE recharge_events SET resolved_at = NULL");
  assert.equal((await later(40_000, () => mock.notify(remote, {}))).text, "fail", "平台仍显示预授权");
  remote.status = 1;
  assert.equal((await later(50_000, () => mock.notify(remote))).text, "success");
  assert.deepEqual([balance(), (await adminOrder(order.orderNo)).paidVia, await reasons()], [1000, "notify", []], "否认的记录随到账清除");
});

test("replaying what the platform denied does not flood it with queries", async () => {
  await configure();
  const { remote } = await openOrder();
  remote.status = 4;
  const url = mock.returnUrl(remote);
  for (let index = 0; index < 30; index += 1) await replay(url);
  assert.equal(queries().length, 2, "第一次，以及否认之后的第一次");
  assert.equal((await events())[0].count, 1);
});

test("the platform saying the trade belongs elsewhere, or to another amount, is a no as well", async () => {
  await configure();
  const { order, remote } = await openOrder();
  const row = { code: 1, status: 1, out_trade_no: order.orderNo, trade_no: remote.tradeNo, pid: defaultPid, money: "10" };
  for (const [index, query] of [{ ...row, money: "0.01" }, { ...row, out_trade_no: "9".repeat(32) }, { ...row, pid: 9 }].entries()) {
    mock.setControl({ query });
    run("DELETE FROM recharge_events");
    assert.equal((await later(index * 6_000, () => mock.notify(remote))).text, "fail");
    assert.deepEqual([balance(), await reasons()], [0, ["platform_denied"]]);
  }
});

test("a notice without a trade number is checked by order number", async () => {
  await configure();
  const { order, remote } = await openOrder();
  const url = `https://x.test/?${signedNotice(order.orderNo, "")}`;
  assert.deepEqual([(await replay(url)).body, balance(), await reasons()], ["fail", 0, ["platform_denied"]]);
  remote.status = 1;
  assert.equal((await later(6_000, () => replay(url))).body, "success");
  assert.equal(balance(), 1000);
});

// ---- 按交易号查不到时，再按订单号问一次 ----

/** 一个按查询方式分别答复的平台 */
async function platformThat(answer: (tradeNo: string | null, orderNo: string) => object | string) {
  const asked: string[] = [];
  const url = await listen(createServer((request, response) => {
    const { searchParams } = new URL(request.url ?? "", "http://x.test");
    const tradeNo = searchParams.get("trade_no");
    asked.push(tradeNo ? "交易号" : "订单号");
    const reply = answer(tradeNo, searchParams.get("out_trade_no") ?? "");
    if (reply === "500") response.writeHead(500).end();
    else if (reply !== "hang") response.end(typeof reply === "string" ? reply : JSON.stringify(reply));
  }));
  await configure({ gatewayUrl: url });
  return asked;
}
const rowOf = (orderNo: string, tradeNo: string, extra: object = {}) => ({ code: 1, msg: "succ", trade_no: tradeNo, out_trade_no: orderNo, pid: Number(defaultPid), money: "10.00", status: 1, ...extra });
const missing = { code: -1, msg: "订单号不存在" };
/** 下单并收到一次签名有效的通知，返回结果 */
async function notifiedOrder() {
  const { orderNo } = (await create(alice)).body.order;
  const { body } = await send(notifyRoute.GET, null, { url: `/api/pay/notify?${signedNotice(orderNo)}` });
  const { status, tradeNo, unconfirmed, unconfirmedReason } = await adminOrder(orderNo);
  return { orderNo, reply: body, status, tradeNo, unconfirmed, reason: unconfirmedReason ?? "" };
}

test("no such trade, and the order itself is unpaid or refunded: that is a no", async () => {
  for (const wording of [missing, { code: -1, msg: "订单未支付" }, { code: 0, msg: "没有该订单" }]) {
    for (const [status, words] of [[0, "未付款"], [2, "已退款"], [3, "已冻结"], [4, "预授权"]] as const) {
      const asked = await platformThat((tradeNo, orderNo) => (tradeNo ? wording : rowOf(orderNo, "R1", { status })));
      const { orderNo, reply, status: orderStatus } = await notifiedOrder();
      assert.deepEqual([reply, orderStatus, balance(), asked], ["fail", "pending", 0, ["交易号", "订单号"]], `${wording.msg} ${status}`);
      const [event] = await events();
      assert.deepEqual([event.reason, event.orderNo], ["platform_denied", orderNo]);
      assert.ok(event.detail?.includes(wording.msg) && event.detail.includes(words), event.detail ?? "");
      run("DELETE FROM recharge_events");
      run("DELETE FROM recharge_orders");
    }
  }
});

test("no such trade, but the order was paid: credited as confirmed", async () => {
  await platformThat((tradeNo, orderNo) => (tradeNo ? missing : rowOf(orderNo, "R1")));
  const { reply, tradeNo, unconfirmed } = await notifiedOrder();
  assert.deepEqual([reply, tradeNo, unconfirmed, balance()], ["success", "R1", false, 1000]);
});

test("answers that neither confirm nor deny are credited on the signature and marked", async () => {
  const cases: Array<[string, (tradeNo: string | null, orderNo: string) => object, RegExp, number]> = [
    ["两种查法都查不到", () => missing, /没有这个交易号.*没有这笔订单/, 2],
    ["订单未支付（文字）", () => ({ code: -1, msg: "订单未支付" }), /^支付平台没有给出可以识别的答复，平台答复：“订单未支付”$/, 2],
    ["商户密钥错误", () => ({ code: -3, msg: "商户密钥错误" }), /“商户密钥错误”/, 2],
    ["认不出的状态 5", (tradeNo, orderNo) => rowOf(orderNo, tradeNo ?? "T1", { status: 5 }), /无法识别的付款状态.*status=5/, 1],
    ["状态是文字", (tradeNo, orderNo) => rowOf(orderNo, tradeNo ?? "T1", { status: "TRADE_SUCCESS" }), /TRADE_SUCCESS/, 1],
    ["没有状态", (tradeNo, orderNo) => rowOf(orderNo, tradeNo ?? "T1", { status: undefined }), /没有返回 status/, 1],
    // 旧版每打开一次付款链接就新建一条记录：返回的是另一条，它未付款与所问的这笔无关
    ["忽略交易号，另一条未付款", (_, orderNo) => rowOf(orderNo, "R1", { status: 0 }), /不支持按交易号查询/, 1],
    ["忽略交易号，另一条已退款", (_, orderNo) => rowOf(orderNo, "R1", { status: 2 }), /不支持按交易号查询/, 1],
  ];
  for (const [index, [name, answer, words, times]] of cases.entries()) {
    const asked = await platformThat(answer);
    const { reason, reply, status, tradeNo, unconfirmed } = await notifiedOrder();
    assert.deepEqual([reply, status, tradeNo, unconfirmed, balance(), asked.length], ["success", "paid", "T1", true, (index + 1) * 1000, times], name);
    assert.match(reason, words, name);
    run("DELETE FROM recharge_orders");
  }
  assert.deepEqual(await reasons(), []);
});

test("an order row that names the asked trade, or names none, speaks for it even when the first question got lost", async () => {
  for (const [row, denied] of [[{ trade_no: "T1" }, true], [{ trade_no: "t1" }, true], [{ trade_no: undefined }, true], [{ trade_no: "R1" }, false]] as const) {
    // 第一次没有问到；旧版平台按订单号返回的可能是另一条
    const asked = await platformThat((tradeNo, orderNo) => (tradeNo ? "500" : { ...rowOf(orderNo, "", { status: 0 }), ...row }));
    const { reply, unconfirmed } = await notifiedOrder();
    assert.deepEqual([reply, unconfirmed, asked], [denied ? "fail" : "success", !denied, ["交易号", "订单号"]], JSON.stringify(row));
    run("DELETE FROM recharge_orders");
  }
});

test("an answer that names no trade still speaks for the order", async () => {
  // JSON.stringify 写不出没有引号的超长数字，因此直接给出文本
  for (const field of ["", '"trade_no":null,', '"trade_no":"",', '"trade_no":2026122410000012345,']) {
    const answer = (status: number) => (_: string | null, orderNo: string) => `{"code":1,${field}"out_trade_no":"${orderNo}","pid":${defaultPid},"money":"10.00","status":${status}}`;
    for (const status of [0, 2, 3, 4]) {
      const asked = await platformThat(answer(status));
      const { orderNo, reply, status: orderStatus } = await notifiedOrder();
      assert.deepEqual([reply, orderStatus, balance(), asked, await reasons()], ["fail", "pending", 0, ["交易号"], ["platform_denied"]], `${field} ${status}`);
      // 担保也不行：平台说的就是这笔订单
      assert.equal((await vouch(admin, orderNo, { tradeNo: "T1" })).body.code, status === 0 ? "trade_unpaid" : "payment_refused");
      run("DELETE FROM recharge_events");
      run("DELETE FROM recharge_orders");
    }
    await platformThat(answer(1));
    const { reply, tradeNo, unconfirmed } = await notifiedOrder();
    assert.deepEqual([reply, tradeNo, unconfirmed, balance(), await reasons()], ["success", "T1", false, 1000, []], field);
    run("DELETE FROM recharge_orders");
    run("DELETE FROM credit_ledger");
    run("UPDATE users SET credit_balance = 0");
  }
});

test("a paid answer without a readable amount is not a different amount", async () => {
  for (const [index, money] of [undefined, null, "", "10.00元", {}].entries()) {
    const asked = await platformThat((tradeNo, orderNo) => rowOf(orderNo, tradeNo ?? "T1", { money }));
    const { orderNo, reason, reply, unconfirmed } = await notifiedOrder();
    assert.deepEqual([reply, unconfirmed, balance(), await reasons(), asked.length], ["success", true, (2 * index + 1) * 1000, [], 1], String(money));
    assert.match(reason, /显示已付款，但没有返回可以识别的金额.*money/);
    // 通知丢失时，用户和管理员核对不出来，但可以线下核实
    const { orderNo: lost } = (await create(alice)).body.order;
    run("DELETE FROM recharge_queries");
    assert.equal((await check(alice, lost)).body.result, "abnormal");
    assert.match((await adminCheck(admin, lost)).body.message, /没有返回可以识别的金额.*确认收款后使用“线下核实入账”/);
    assert.equal((await vouch(admin, lost, { tradeNo: `LOST-${index}` })).status, 200);
    run("UPDATE recharge_orders SET trade_no = NULL");
    assert.equal((await adminOrder(orderNo)).status, "paid");
    age(orderNo, 1);
    age(lost, 1);
  }
  // 给出了数字而且不等，就是金额不符，不论写法
  for (const money of ["9.99", 9.99, "0", "-10", "10.005", "1e9"]) {
    await platformThat((tradeNo, orderNo) => rowOf(orderNo, tradeNo ?? "T1", { money }));
    const { reply, status } = await notifiedOrder();
    assert.deepEqual([reply, status, await reasons()], ["fail", "pending", ["platform_denied"]], String(money));
    run("DELETE FROM recharge_events");
    run("DELETE FROM recharge_orders WHERE status = 'pending'");
  }
});

test("a signature alone fills in the trade number of a vouched order but leaves the mark", async () => {
  await configure();
  const { order, remote } = await openOrder();
  breakQueries();
  await vouch(admin, order.orderNo, { tradeNo: "ALIPAY-1" });
  assert.equal((await mock.notify(remote)).text, "success");
  const after = await adminOrder(order.orderNo);
  assert.deepEqual([after.unconfirmed, after.manual?.unverified, after.tradeNo, await reasons()], [true, true, remote.tradeNo, ["manual_trade_mismatch"]]);
  // 反复重放不会反复查单，也不会改变什么
  const before = queries().length;
  for (let index = 0; index < 10; index += 1) assert.equal((await mock.notify(remote)).text, "success");
  assert.equal(queries().length, before);
  // 平台恢复后再来一次通知，就能得到确认
  mock.setControl({});
  assert.equal((await later(6_000, () => mock.notify(remote))).text, "success");
  assert.deepEqual([(await adminOrder(order.orderNo)).unconfirmed, balance()], [false, 1000]);
});

test("when the platform later denies a payment that was credited on its signature, the admin is told", async () => {
  await configure();
  const { order, remote } = await openOrder();
  breakQueries();
  remote.status = 4;
  const url = mock.returnUrl(remote);
  assert.equal((await replay(url)).body, "success", "平台故障时的第一次重放拦不住");
  assert.equal((await adminOrder(order.orderNo)).unconfirmed, true, "但看得出来");
  mock.setControl({});
  await later(6_000, () => replay(url));
  const [event] = await events();
  assert.deepEqual([event.reason, event.orderNo, balance()], ["platform_denied", order.orderNo, 1000]);
  // 平台确认的是另一笔交易：交易号以平台确认的为准，并让管理员比对
  const other = { ...remote, status: 1, tradeNo: "REAL" };
  mock.rows.push(other);
  assert.equal((await mock.notify(other)).text, "success");
  const { tradeNo, unconfirmed } = await adminOrder(order.orderNo);
  assert.deepEqual([tradeNo, unconfirmed, balance()], ["REAL", false, 1000]);
  const compare = (await events()).find(({ reason }) => reason === "manual_trade_mismatch");
  assert.ok(compare?.detail?.includes(remote.tradeNo) && compare.tradeNo === "REAL", compare?.detail ?? "");
});

test("an answer that arrives after the platform confirmed the payment leaves no denial behind", async () => {
  let release = () => undefined as void;
  const released = new Promise<void>((resolve) => (release = resolve));
  let arrived = () => undefined as void;
  const firstAsked = new Promise<void>((resolve) => (arrived = resolve));
  let count = 0;
  const url = await listen(createServer((request, response) => {
    const orderNo = new URL(request.url ?? "", "http://x.test").searchParams.get("out_trade_no") ?? "";
    count += 1;
    if (count > 1) return void response.end(JSON.stringify(rowOf(orderNo, "t1"))); // 大小写不同也是同一笔
    arrived();
    void released.then(() => response.end(JSON.stringify(rowOf(orderNo, "T1", { status: 0 }))));
  }));
  await configure({ gatewayUrl: url });
  const { orderNo } = (await create(alice)).body.order;
  const back = goBack(`https://x.test/?${signedNotice(orderNo)}`);
  await firstAsked;
  assert.equal((await replay(`https://x.test/?${signedNotice(orderNo)}`)).body, "success");
  release();
  await back;
  assert.deepEqual([balance(), (await adminOrder(orderNo)).unconfirmed, await reasons()], [1000, false, []]);
  // 以前留下的同一笔交易的否认，重新核对得到已付款时清除；另一笔交易的保留
  for (const tradeNo of ["T1", "OTHER"]) {
    run("INSERT INTO recharge_events (id, fingerprint, category, reason, source, verified, order_no, trade_no, amount, merchant_id, trade_status, first_seen_at, last_seen_at) VALUES (?, ?, 'action', 'platform_denied', 'return', 1, ?, ?, '10', '1001', 'TRADE_SUCCESS', '2026-01-01', '2026-01-01')", tradeNo, tradeNo, orderNo, tradeNo);
  }
  assert.equal((await adminCheck(admin, orderNo)).body.result, "paid");
  assert.deepEqual((await events()).map(({ tradeNo }) => tradeNo), ["OTHER"]);
});

test("a new trade number that could not be handled is not acknowledged a moment later", async () => {
  for (const failure of ["名额用完", "写库失败"]) {
    await configure();
    const { order, remote } = await openOrder();
    breakQueries();
    assert.equal((await mock.notify(remote)).text, "success");
    mock.setControl({});
    const second = { ...remote, status: 1, tradeNo: `SECOND-${order.orderNo}` };
    mock.rows.push(second);
    if (failure === "名额用完") {
      assert.equal((await withNoticeSlots(0, () => mock.notify(second))).text, "fail");
    } else {
      run("CREATE TRIGGER broken BEFORE UPDATE ON recharge_orders BEGIN SELECT RAISE(ABORT, 'injected'); END");
      assert.equal((await mock.notify(second)).status, 500);
      run("DROP TRIGGER broken");
    }
    const before = queries().length;
    assert.deepEqual([(await mock.notify(second)).text, queries().length], ["fail", before], `${failure}：立即重发，不查单，也不能说处理过了`);
    assert.equal((await later(6_000, () => mock.notify(second))).text, "success");
    const own = (await events()).filter(({ orderNo }) => orderNo === order.orderNo);
    assert.deepEqual(own.map(({ reason, tradeNo }) => [reason, tradeNo]), [["manual_trade_mismatch", second.tradeNo]], failure);
  }
});

// ---- 平台没有明确答复 ----

test("platforms that cannot answer still get their notices credited", async () => {
  await configure();
  for (const query of [{ code: -1, msg: "接口不存在" }, { code: -3, msg: "No Act!" }, {}, { code: -1, msg: "订单号不存在" }]) {
    const { order, remote } = await openOrder();
    mock.setControl({ query });
    const before = balance();
    assert.equal((await mock.notify(remote)).text, "success", JSON.stringify(query));
    assert.equal(balance(), before + 1000);
    assert.equal((await adminOrder(order.orderNo)).unconfirmed, true);
    mock.setControl({});
    age(order.orderNo, 1);
  }
  assert.deepEqual(await reasons(), []);
});

test("a platform that hangs is answered before it gives up waiting", async () => {
  const hanging = await listen(createServer(() => undefined));
  await configure({ gatewayUrl: hanging });
  const { orderNo } = (await create(alice)).body.order;
  const startedAt = Date.now();
  const { body } = await send(notifyRoute.GET, null, { url: `/api/pay/notify?${signedNotice(orderNo)}` });
  const waited = Date.now() - startedAt;
  assert.deepEqual([body, balance()], ["success", 1000]);
  assert.equal((await adminOrder(orderNo)).unconfirmedReason, "网关响应超时");
  assert.ok(waited >= 2_900 && waited < 4_000, `等了 ${waited} 毫秒；公开的彩虹源码只等 5 秒`);
});

/** 只留很少的名额，测试排队 */
async function withNoticeSlots<T>(concurrent: number, action: () => Promise<T>): Promise<T> {
  const before = noticeLimits.concurrent;
  noticeLimits.concurrent = concurrent;
  try {
    return await action();
  } finally {
    noticeLimits.concurrent = before;
  }
}

test("too many queries at once is not the same as no answer", async () => {
  await configure();
  const { remote } = await openOrder();
  await withNoticeSlots(0, async () => {
    const startedAt = Date.now();
    assert.deepEqual([(await mock.notify(remote)).text, balance(), await reasons()], ["fail", 0, []]);
    const waited = Date.now() - startedAt;
    assert.ok(waited >= 950 && waited < 2_000, `等了 ${waited} 毫秒`);
  });
  assert.equal((await mock.notify(remote)).text, "success", "平台重发后到账");
});

test("notices wait their turn for up to a second instead of failing at once", async () => {
  const asked = await platformThat((tradeNo, orderNo) => rowOf(orderNo, tradeNo ?? "T1"));
  const orders: string[] = [];
  for (let index = 0; index < 12; index += 1) {
    const { orderNo } = (await create(alice)).body.order;
    age(orderNo, 1);
    orders.push(orderNo);
  }
  const notifyAll = () => Promise.all(orders.map(async (orderNo) => (await send(notifyRoute.GET, null, { url: `/api/pay/notify?${signedNotice(orderNo)}` })).body));
  assert.deepEqual(await withNoticeSlots(2, notifyAll), orders.map(() => "success"));
  assert.deepEqual([balance(), asked.length], [12_000, 12]);
});

test("waiting for a turn and a slow platform together stay well under what the platform allows", async () => {
  await platformThat(() => "hang");
  const [first, second] = [(await create(alice)).body.order.orderNo, (await create(alice)).body.order.orderNo];
  const notify = async (orderNo: string) => {
    const startedAt = Date.now();
    const { body } = await send(notifyRoute.GET, null, { url: `/api/pay/notify?${signedNotice(orderNo)}` });
    return [body, Date.now() - startedAt] as const;
  };
  await withNoticeSlots(1, async () => {
    const running = notify(first);
    await new Promise((resolve) => setTimeout(resolve, 2_100)); // 第一笔还要约 0.9 秒才让出名额
    const [reply, waited] = await notify(second);
    assert.ok(reply === "success" && waited < 3_750, `${reply} ${waited}`);
    assert.equal((await running)[0], "success");
  });
});

test("a slot is given back even when the query blows up", async () => {
  await configure();
  const { remote } = await openOrder();
  const original = epay.query;
  epay.query = async () => {
    throw new Error("injected");
  };
  try {
    await withNoticeSlots(1, async () => {
      for (let index = 0; index < 3; index += 1) {
        const startedAt = Date.now();
        assert.deepEqual([(await mock.notify(remote)).status, balance()], [500, 0]);
        assert.ok(Date.now() - startedAt < 500, "名额没有归还时会先等 1 秒");
      }
    });
    // 用户和管理员的名额记在数据库里，同样归还
    assert.equal((await check(alice, remote.orderNo)).status, 500);
    assert.equal(db.getDb().prepare("SELECT COUNT(*) AS n FROM recharge_queries WHERE finished_at IS NULL").get()?.n, 0);
  } finally {
    epay.query = original;
  }
  assert.equal((await withNoticeSlots(1, () => mock.notify(remote))).text, "success");
});

test("notice queries neither use up nor wait for the slots of users and admins", async () => {
  await configure();
  const { remote } = await openOrder();
  for (let index = 0; index < 10; index += 1) run("INSERT INTO recharge_queries (id, order_no, started_at) VALUES (?, 'x', ?)", `busy${index}`, new Date().toISOString());
  assert.equal((await mock.notify(remote)).text, "success");
  assert.equal(balance(), 1000);
});

// ---- 正常的付款 ----

test("the same notice arriving many times at once asks the platform once, and all are acknowledged", async () => {
  await configure();
  const { remote } = await openOrder();
  const replies = await Promise.all(Array.from({ length: 20 }, () => mock.notify(remote)));
  assert.ok(replies.every(({ text }) => text === "success"));
  assert.deepEqual([balance(), topups().length], [1000, 1]);
  assert.ok(queries().length <= 2, String(queries().length)); // 通过真实的 HTTP 到达，可能分成前后两批
  // 已经到账并确认过的，再重放不会再问
  const before = queries().length;
  for (let index = 0; index < 5; index += 1) assert.equal((await mock.notify(remote)).text, "success");
  assert.equal(queries().length, before);
});

test("on a platform with one row per visit, each row is judged on its own", async () => {
  const legacy = await legacyPlatform();
  const { order } = (await create(alice)).body;
  await fetch(order.payUrl);
  await fetch(order.payUrl);
  const [refunded, paid] = legacy.rows;
  refunded.status = 2;
  assert.equal((await replay(legacy.returnUrl(refunded))).body, "fail");
  assert.equal((await legacy.notify(paid)).text, "success");
  assert.deepEqual([balance(), (await adminOrder(order.orderNo)).tradeNo], [1000, paid.tradeNo]);
  // 没有收到钱的另一条不能让管理员以为用户付了两次；真的又付了一笔时才提醒
  const third = { ...refunded, status: 4, tradeNo: "THIRD" };
  legacy.rows.push(third);
  for (const open of [goBack, replay]) {
    run("DELETE FROM recharge_queries");
    await open(legacy.returnUrl(third));
  }
  assert.ok(!(await reasons()).includes("duplicate_payment"));
  third.status = 1;
  assert.equal((await later(6_000, () => legacy.notify(third))).text, "success");
  assert.ok((await reasons()).includes("duplicate_payment"));
  assert.equal(balance(), 1000);
});

test("a platform that only looks at the order number can confirm an order, but not a second payment", async () => {
  const legacy = await legacyPlatform();
  legacy.setControl({ ignoreTradeNo: true });
  const { order } = (await create(alice)).body;
  await fetch(order.payUrl);
  await fetch(order.payUrl);
  // 付的是第二条，而平台只会返回第一条（未付款）：不是明确的否认，凭签名入账
  assert.equal((await legacy.notify(legacy.rows[1])).text, "success");
  assert.deepEqual([balance(), (await adminOrder(order.orderNo)).tradeNo], [1000, legacy.rows[1].tradeNo]);
  assert.equal((await adminOrder(order.orderNo)).unconfirmed, true);
  // 第一条后来也付了：平台只确认了这一条，之前那条没有确认过，因此让管理员比对，不直接说付了两次
  assert.equal((await legacy.notify(legacy.rows[0])).text, "success");
  const [compare, ...others] = await events();
  assert.deepEqual([balance(), compare.reason, others.length], [1000, "manual_trade_mismatch", 0]);
  assert.ok(compare.detail?.includes(legacy.rows[1].tradeNo), compare.detail ?? "");

  // 反过来：先付第一条，再付第二条。平台只会说第一条已付款，不能因此当成“没有付两次”
  run("DELETE FROM recharge_events");
  const { order: next } = (await create(alice)).body;
  await fetch(next.payUrl);
  await fetch(next.payUrl);
  await legacy.notify(legacy.rows[2]);
  assert.equal((await legacy.notify(legacy.rows[3])).text, "success");
  assert.deepEqual([balance(), (await events()).map(({ reason, tradeNo }) => [reason, tradeNo])], [2000, [["manual_trade_mismatch", legacy.rows[3].tradeNo]]]);
});

test("on a platform that ignores trade numbers, two payments leave one reminder whichever notice comes first", async () => {
  const legacy = await legacyPlatform();
  legacy.setControl({ ignoreTradeNo: true });
  const reminders = async () => (await events()).map(({ reason, tradeNo }) => [reason, tradeNo]);
  for (const reversed of [false, true]) {
    const { order } = (await create(alice)).body;
    await fetch(order.payUrl);
    await fetch(order.payUrl);
    const [first, second] = legacy.rows.slice(-2);
    [first.status, second.status] = [1, 1];
    const before = balance();
    for (const row of reversed ? [second, first] : [first, second]) assert.equal((await legacy.notify(row)).text, "success");
    const { tradeNo, unconfirmed } = await adminOrder(order.orderNo);
    assert.deepEqual([balance() - before, tradeNo, unconfirmed, await reminders()], [1000, first.tradeNo, false, [["manual_trade_mismatch", second.tradeNo]]], String(reversed));
    run("DELETE FROM recharge_events");
  }
  // 第一笔是在平台故障时凭签名到账的，第二笔的通知同样不能悄悄丢掉
  const { order } = (await create(alice)).body;
  await fetch(order.payUrl);
  await fetch(order.payUrl);
  const [first, second] = legacy.rows.slice(-2);
  legacy.setControl({ query: { code: -9, msg: "系统维护" } });
  await legacy.notify(first);
  legacy.setControl({ ignoreTradeNo: true });
  assert.equal((await legacy.notify(second)).text, "success");
  assert.deepEqual([(await adminOrder(order.orderNo)).unconfirmed, await reminders()], [false, [["manual_trade_mismatch", second.tradeNo]]]);
});

test("a platform whose notices and queries use different numbers does not cause a reminder for every order", async () => {
  await platformThat((tradeNo, orderNo) => (tradeNo ? missing : rowOf(orderNo, "R1")));
  const { orderNo } = await notifiedOrder();
  await goBack(`https://x.test/?${signedNotice(orderNo)}`);
  assert.deepEqual([balance(), await reasons()], [1000, []]);
  // 之后又有一个交易号签了名，平台说没有它、只说订单付过款：不能证明没有付第二次，留给管理员核对
  assert.equal((await replay(`https://x.test/?${signedNotice(orderNo, "T2")}`)).body, "success");
  assert.deepEqual([balance(), (await events()).map(({ reason, tradeNo }) => [reason, tradeNo])], [1000, [["manual_trade_mismatch", "T2"]]]);
});

test("one payment under two numbers is never called two payments, whichever way the user comes back", async () => {
  const platforms = {
    直接返回另一个编号: (_: string | null, orderNo: string) => rowOf(orderNo, `R${orderNo}`),
    说没有这个交易号: (tradeNo: string | null, orderNo: string) => (tradeNo ? missing : rowOf(orderNo, `R${orderNo}`)),
  };
  for (const [name, answer] of Object.entries(platforms)) {
    for (const first of [replay, goBack]) {
      const asked = await platformThat(answer);
      const { orderNo } = (await create(alice)).body.order;
      const url = `https://x.test/?${signedNotice(orderNo)}`;
      const before = balance();
      run("DELETE FROM recharge_queries");
      await first(url);
      assert.equal((await later(6_000, () => replay(url))).body, "success");
      const label = `${name}，${first === replay ? "通知" : "跳回"}先到`;
      assert.deepEqual([balance() - before, (await adminOrder(orderNo)).tradeNo, (await adminOrder(orderNo)).unconfirmed], [1000, `R${orderNo}`, false], label);
      // 平台反复重发，不再查单，也不会变成“付了两次”
      const count = asked.length;
      for (let index = 1; index <= 3; index += 1) assert.equal((await later(index * 70_000, () => replay(url))).body, "success");
      assert.equal(asked.length, count, label);
      const own = await events();
      assert.ok(own.every(({ reason }) => reason === "manual_trade_mismatch") && own.length <= 1, `${label} ${own.map(({ reason }) => reason).join()}`);
      if (own[0]) {
        assert.deepEqual([own[0].tradeNo, own[0].otherTradeNo, own[0].detail], ["T1", `R${orderNo}`, `支付平台确认的是 R${orderNo}，没有单独确认这一个`], label);
        assert.match(own[0].advice ?? "", /也可能是同一笔付款的两种编号，不要直接退款.*只有一条就不用退款；有两条才退掉多付的一笔，也就是交易号不是 R\d+ 的那一条，不要退到账的 R/);
      }
      run("DELETE FROM recharge_events");
      age(orderNo, 1);
    }
  }
});

test("when the platform confirms the later number after all, the earlier one is what needs comparing", async () => {
  let isDown = true;
  await platformThat((tradeNo, orderNo) => (isDown ? "500" : tradeNo === "T1" ? rowOf(orderNo, "T1", { status: 4 }) : rowOf(orderNo, tradeNo ?? "T2")));
  const { orderNo } = await notifiedOrder(); // 平台故障，凭 T1 的签名到账，其实是没有扣成的预授权
  const url = `https://x.test/?${signedNotice(orderNo, "T2")}`;
  assert.equal((await replay(url)).body, "success");
  assert.deepEqual((await events()).map(({ otherTradeNo, reason, tradeNo }) => [reason, tradeNo, otherTradeNo]), [["duplicate_payment", "T2", "T1"]]);
  assert.equal((await replay(`https://x.test/?${signedNotice(orderNo, "T3")}`)).body, "success");
  isDown = false;
  await goBack(url); // 用户带着 T2 跳回时平台恢复了
  assert.deepEqual([(await adminOrder(orderNo)).tradeNo, (await adminOrder(orderNo)).unconfirmed, balance()], ["T2", false, 1000]);
  const all = await events();
  assert.deepEqual(all.map(({ otherTradeNo, reason, tradeNo }) => [reason, tradeNo, otherTradeNo]).sort(), [["duplicate_payment", "T3", "T1"], ["manual_trade_mismatch", "T2", "T1"]], "“T2 是第二笔付款”不再成立，T3 仍要核对");
  assert.match(all.find(({ tradeNo }) => tradeNo === "T2")?.advice ?? "", /（T1 和 T2）.*交易号不是 T2 的那一条，不要退到账的 T2/);
});

test("a second payment that is already on record is acknowledged without asking again", async () => {
  const legacy = await legacyPlatform();
  const { order } = (await create(alice)).body;
  await fetch(order.payUrl);
  await fetch(order.payUrl);
  const [first, second] = legacy.rows;
  await legacy.notify(first);
  // 先被否认，后来真的付了款：否认的记录随之消失，只留下需要退款的提醒
  second.status = 4;
  assert.equal((await replay(legacy.returnUrl(second))).body, "fail");
  assert.deepEqual(await reasons(), ["platform_denied"]);
  second.status = 1;
  assert.equal((await later(6_000, () => legacy.notify(second))).text, "success");
  assert.deepEqual(await reasons(), ["duplicate_payment"]);
  const asked = () => legacy.requests.filter(({ path }) => path === "/api.php").length;
  const before = asked();
  second.status = 2; // 管理员退掉多付的一笔，标记已处理；之后再打开当时的地址，不会冒出新的记录
  run("UPDATE recharge_events SET resolved_at = '2026-01-01'");
  for (let index = 1; index <= 5; index += 1) {
    assert.equal((await later(index * 61_000, () => replay(legacy.returnUrl(second)))).body, "success");
    await later(index * 61_000, () => goBack(legacy.returnUrl(second)));
  }
  assert.deepEqual([asked() - before, (await events("status=open")).length, (await events()).length, balance()], [0, 0, 1, 1000]);
});

// ---- 付款后跳回 ----

test("coming back from the platform asks it once and credits only a confirmed payment", async () => {
  await configure();
  const { order, remote } = await openOrder();
  remote.status = 4;
  const back = await goBack(mock.returnUrl(remote));
  assert.deepEqual([back.status, back.headers.get("location"), balance(), queries().length], [303, `/recharge?order=${order.orderNo}`, 0, 1]);
  assert.deepEqual((await events()).map(({ reason, source }) => [reason, source]), [["platform_denied", "return"]]);
  // 反复打开跳回地址也受查单次数的限制
  for (let index = 0; index < 5; index += 1) await goBack(mock.returnUrl(remote));
  assert.equal(queries().length, 1);
  run("DELETE FROM recharge_queries");
  remote.status = 1;
  await goBack(mock.returnUrl(remote));
  const paid = await adminOrder(order.orderNo);
  assert.deepEqual([paid.status, paid.paidVia, paid.tradeNo, balance(), queries().length], ["paid", "return", remote.tradeNo, 1000, 2]);
  await goBack(mock.returnUrl(remote));
  assert.equal(queries().length, 2, "已经到账后再打开，不再查单");
});

test("an unclear answer never credits on return, only the notice can", async () => {
  await configure();
  const { remote } = await openOrder();
  remote.status = 1;
  breakQueries();
  await goBack(mock.returnUrl(remote));
  assert.deepEqual([balance(), await reasons()], [0, []]);
  assert.equal((await mock.notify(remote)).text, "success");
  assert.equal(balance(), 1000);
});

test("an old order is still settled on return, and an unsigned return asks nobody", async () => {
  await configure();
  const { order, remote } = await openOrder();
  await send(returnRoute.GET, null, { url: `/api/pay/return?out_trade_no=${order.orderNo}&trade_status=TRADE_SUCCESS&sign=${"0".repeat(32)}` });
  assert.equal(queries().length, 0);
  age(order.orderNo, 10);
  remote.status = 1;
  await goBack(mock.returnUrl(remote));
  assert.equal(balance(), 1000);
});

test("when the platform cannot be asked, coming back does nothing and the notice decides", async () => {
  const settings = await configure({ gatewayUrl: "http://pay.example.com" });
  assert.match(settings.warnings.join(), /不能向平台查单.*冒充通知.*https/);
  const { orderNo } = (await create(alice)).body.order;
  const url = `https://x.test/?${signedNotice(orderNo)}`;
  const back = await goBack(url);
  assert.deepEqual([back.headers.get("location"), balance(), await reasons()], [`/recharge?order=${orderNo}`, 0, []]);
  // 不留记录，也不占用查单的名额
  await goBack(`https://x.test/?${new URLSearchParams(mock.signed({ ...Object.fromEntries(signedNotice(orderNo)), sign: "", sign_type: "", money: "9" }))}`);
  assert.deepEqual([await reasons(), db.getDb().prepare("SELECT COUNT(*) AS n FROM recharge_queries").get()?.n], [[], 0]);
  assert.equal((await replay(url)).body, "success");
  const { paidVia, unconfirmed, unconfirmedReason } = await adminOrder(orderNo);
  assert.deepEqual([balance(), paidVia, unconfirmed, unconfirmedReason], [1000, "notify", true, "网关地址不是 https，不能向支付平台查单"]);
});

test("clearing the gateway address after switching recharge off does not lose payments already on their way", async () => {
  await configure();
  const { order, remote } = await openOrder();
  const denied = await openOrder();
  denied.remote.status = 4;
  const url = mock.returnUrl(denied.remote);
  assert.equal((await replay(url)).body, "fail");
  assert.equal((await saveSettings({ enabled: false, gatewayUrl: "", merchantKey: defaultKey })).status, 200);
  assert.equal((await goBack(mock.returnUrl(remote))).status, 303);
  assert.equal(balance(), 0, "跳回时不能查单，什么都不做");
  assert.equal((await mock.notify(remote)).text, "success");
  const { unconfirmed, unconfirmedReason } = await adminOrder(order.orderNo);
  assert.deepEqual([balance(), unconfirmed, unconfirmedReason], [1000, true, "支付设置里没有网关地址，不能向支付平台查单"]);
  assert.deepEqual([(await later(6_000, () => replay(url))).body, balance()], ["fail", 1000], "平台否认过的仍然不入账");
  for (const address of ["", "pay.example.com", "https://"]) assert.equal(canQueryGateway(address), false);
});

test("what an https gateway denied stays denied after switching to one that cannot be asked", async () => {
  await configure();
  const { remote } = await openOrder();
  remote.status = 4;
  const url = mock.returnUrl(remote);
  assert.equal((await replay(url)).body, "fail");
  await saveSettings({ gatewayUrl: "http://pay.example.com", merchantKey: defaultKey });
  assert.deepEqual([(await later(6_000, () => replay(url))).body, balance()], ["fail", 0]);
});

test("coming back to a voided order asks the platform before sending the admin to refund it", async () => {
  await configure();
  const { order, remote } = await openOrder();
  await voidOrder(admin, order.orderNo);
  remote.status = 0; // 预授权已经解冻，平台从来没有收到钱
  await goBack(mock.returnUrl(remote));
  assert.deepEqual([queries().length, await reasons()], [1, []]);
  run("DELETE FROM recharge_queries");
  remote.status = 1;
  await goBack(mock.returnUrl(remote));
  assert.deepEqual([balance(), await reasons()], [0, ["voided_payment"]]);
});

test("a slow platform does not keep the user on a blank page, and the payment still arrives", async () => {
  let orderNo = "";
  const slow = await listen(createServer((_, response) => {
    setTimeout(() => response.end(JSON.stringify({ code: 1, status: 1, out_trade_no: orderNo, pid: defaultPid, money: "10", trade_no: "T1" })), 4_000);
  }));
  await configure({ gatewayUrl: slow });
  orderNo = (await create(alice)).body.order.orderNo;
  const startedAt = Date.now();
  const back = await goBack(`https://x.test/?${signedNotice(orderNo)}`);
  assert.ok(back.status === 303 && Date.now() - startedAt < 3_800);
  assert.equal(balance(), 0);
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  assert.equal(balance(), 1000);
});
