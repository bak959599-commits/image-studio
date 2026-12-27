// 照着建议做完之后，别的管理员（或过几天的自己）还会看到同一条记录：不能再叫人做一次。
// 这里让两位“只会照字面做事”的管理员先后处理同一条记录，最后核对用户实际留下的积分；用户有别的余额，因此重复扣也会成功。
import { test } from "node:test";
import assert from "node:assert/strict";
import * as adminCreditsRoute from "../app/api/admin/users/[id]/credits/route";
import * as db from "../lib/db";
import { adviseAfterCheck, adviseBeforeRefund, adviseOnEvent, describeWayOut, warnBeforeCredit } from "../lib/recharge-advice";
import { createOrderNo, insertOrder, listTradeNumbers, readEvent, readOrder, recordEvent } from "../lib/recharge-store";
import type { EventInput, RechargeOrderRow } from "../lib/recharge-store";
import { rechargeActionReasons } from "../lib/recharge-types";
import type { RechargeCheckResult, RechargeEventReason } from "../lib/recharge-types";
import { admin, alice, balance, bob, configure, events, review, run, send, voidOrder } from "./fixtures/recharge-harness";

type State = "pending" | "voided" | "signed" | "vouched" | "confirmed" | "missing";
const base = 50_000;

/** 标记与调整的先后按毫秒区分。Windows 的定时器最短约 15 毫秒，因此直接等时钟走一格 */
const tick = (): void => {
  const at = Date.now();
  while (Date.now() === at);
};
const adjust = async (amount: number, note: string): Promise<void> => {
  const { body, status } = await send(adminCreditsRoute.POST, admin, { method: "POST", params: { id: alice }, body: { amount, note } });
  assert.equal(status, 200, body.error);
  tick();
};

/** 直接写出某种状态的订单：1000 积分。交易号 T1 */
async function orderIn(state: State): Promise<string> {
  const orderNo = createOrderNo();
  run("UPDATE users SET credit_balance = ? WHERE id = ?", String(base), alice);
  if (state === "missing") {
    return orderNo;
  }
  const at = new Date().toISOString();
  db.atomic((database) => insertOrder(database, {
    order_no: orderNo, user_id: alice, amount_fen: 1000, credits: 1000, credits_per_yuan: 100, pay_type: "alipay", pay_type_label: "支付宝", title: "t",
    merchant_id: "1001", gateway_url: "https://pay.example.test", created_at: at, expires_at: at,
  }));
  if (state === "voided") {
    assert.equal((await voidOrder(admin, orderNo)).status, 200);
  } else if (state !== "pending") {
    run("UPDATE users SET credit_balance = credit_balance + 1000 WHERE id = ?", alice);
    run("UPDATE recharge_orders SET status = 'paid', paid_at = ?, paid_via = ? WHERE order_no = ?", at, state === "vouched" ? "manual" : "notify", orderNo);
    if (state === "vouched") run("UPDATE recharge_orders SET manual_trade_no = NULL, trade_no = NULL"); // 线下核实的编号不能与别的订单重复
    run(state === "vouched" ? "UPDATE recharge_orders SET manual_trade_no = 'T1' WHERE order_no = ?" : "UPDATE recharge_orders SET trade_no = 'T1' WHERE order_no = ?", orderNo);
    if (state === "confirmed") run("UPDATE recharge_orders SET confirmed_at = ? WHERE order_no = ?", at, orderNo);
  }
  return orderNo;
}

const rowOf = (orderNo: string): RechargeOrderRow => readOrder(db.getDb(), orderNo) as RechargeOrderRow;
/** 用户因为这笔订单实际留下的积分 */
const kept = (): number => balance() - base;
const mark = async (orderNo: string, result: "received" | "reclaimed", note = ""): Promise<void> => {
  assert.equal((await review(admin, orderNo, { result, note })).status, 200);
  tick();
};
/** 记下一条异常记录，返回读取建议的函数：订单状态变了，建议也要变 */
function recorded(reason: RechargeEventReason, orderNo: string, extra: Partial<EventInput> = {}): () => Promise<string> {
  run("DELETE FROM recharge_events");
  db.atomic((database) => recordEvent(database, {
    reason, source: "notify", verified: true, userId: alice, orderNo, tradeNo: "T2", amount: "10", merchantId: "1001", tradeStatus: "TRADE_SUCCESS", ...extra,
  }, new Date().toISOString()));
  return async () => {
    const [event] = await events();
    assert.ok(event.advice && !/undefined|null|NaN/.test(event.advice) && event.advice.includes("标记为已处理"), event.advice ?? "没有建议");
    return event.advice;
  };
}
const checked = (orderNo: string, result: RechargeCheckResult) => async () => adviseAfterCheck(rowOf(orderNo), result, listTradeNumbers(db.getDb(), orderNo));

/** 处理时的习惯。备注没写订单号、又没有标记的，本站无从知道，只能靠文字提醒，因此不在这里 */
const habits = [
  { name: "都照做", numbered: true, marks: true }, { name: "忘了标记", numbered: true, marks: false }, { name: "备注忘了写订单号", numbered: false, marks: true },
];
type Habit = (typeof habits)[number];

/** 照字面执行建议。received 是平台后台的事实：这笔钱收到了、没有退；owed 是用户应该留下的积分，含糊的建议要求先看流水时用它 */
async function follow(advice: string, orderNo: string, { marks, numbered }: Habit, truth: { received: boolean; owed: number }): Promise<string[]> {
  const did: string[] = [];
  const note = numbered ? `订单 ${orderNo}` : "忘了写";
  const change = async (amount: number): Promise<void> => {
    if (amount !== 0) {
      await adjust(amount, note);
      did.push(`${amount > 0 ? "+" : ""}${amount}`);
    }
  };
  if (/先“作废”这笔订单/.test(advice) && truth.received && !rowOf(orderNo).voided_at) {
    assert.equal((await voidOrder(admin, orderNo)).status, 200);
    did.push("作废");
  }
  const [, verb = "", amount = ""] = /用“调整余额”(扣回|补回|补上|补) (\d+) 积分/.exec(advice) ?? [];
  const isDeduction = verb === "扣回";
  // “确实没有收到钱”才扣回、“钱还在”才补；按实际收到的金额调整差额的，两个方向都照做
  if (verb && (/使合计等于/.test(advice) || isDeduction !== truth.received)) {
    await change(isDeduction ? -Number(amount) : Number(amount));
  } else if (!verb && /在积分流水里搜这个订单号/.test(advice)) {
    await change(truth.owed - kept());
  }
  if (marks && /(标记为|标记改为)“已扣回”/.test(advice) && !truth.received) {
    await mark(orderNo, "reclaimed");
    did.push("标记已扣回");
  }
  if (marks && /(标记改为|标记为|钱还在的是)“已核实收款”/.test(advice) && !/已经标记为“已核实收款”/.test(advice) && truth.received) {
    await mark(orderNo, "received");
    did.push("标记已收款");
  }
  return did;
}

const past: Record<string, (orderNo: string) => Promise<void>> = {
  什么都没做: async () => undefined,
  全部扣回没有标记: (no) => adjust(-1000, `扣回 ${no}`),
  全部扣回并标记: async (no) => (await adjust(-1000, `扣回 ${no}`), mark(no, "reclaimed")),
  扣了没写订单号只标记: async (no) => (await adjust(-1000, "忘了写"), mark(no, "reclaimed")),
  只扣了一部分: (no) => adjust(-300, `部分退款 ${no}`),
  备注写了两个订单号并标记: async (no) => (await adjust(-1000, `扣回 ${no} 和 ${createOrderNo()}`), mark(no, "reclaimed")),
  扣错又补回: async (no) => (await adjust(-1000, no), adjust(1000, `更正 ${no}`)),
  扣回标记后补回忘了改标记: async (no) => (await adjust(-1000, no), await mark(no, "reclaimed"), adjust(1000, `补回 ${no}`)),
  扣回标记后补回并改了标记: async (no) => (await adjust(-1000, no), await mark(no, "reclaimed"), await adjust(1000, `补回 ${no}`), mark(no, "received")),
  扣回后补回都没写订单号只有标记: async (no) => (await adjust(-1000, "x"), await mark(no, "reclaimed"), await adjust(1000, "y"), mark(no, "received")),
  扣回补回并标记但补回没写订单号: async (no) => (await adjust(-1000, no), await adjust(1000, "忘了写"), mark(no, "received")),
  扣回标记后补回写了两个订单号忘了改标记: async (no) => (await adjust(-1000, no), await mark(no, "reclaimed"), adjust(1000, `补回 ${no}、${createOrderNo()}`)),
  扣回后补回写了两个订单号没有标记: async (no) => (await adjust(-1000, no), adjust(1000, `补回 ${no}、${createOrderNo()}`)),
  标记已收款之后又扣回写了两个订单号: async (no) => (await mark(no, "received"), adjust(-1000, `退款 ${no}、${createOrderNo()}`)),
  标记已收款之后又扣回忘了标记: async (no) => (await mark(no, "received"), adjust(-1000, `退款 ${no}`)),
  先多给一份又扣掉: async (no) => (await adjust(1000, `补第二笔 ${no}`), adjust(-1000, `退款 ${no}`)),
};

// ---- 平台的账目：最后用户留下的积分必须等于他真的付了、没有退的钱 ----

/** 平台上的一笔付款，单位是分。订单的比例是 1 元 100 积分，因此一分钱正好对应一个积分 */
interface Payment {
  number: string;
  fen: number;
  refunded: number;
}
const paidTotal = (book: Payment[]): number => book.reduce((sum, { fen, refunded }) => sum + fen - refunded, 0);

/** 照字面处理一条建议，对着平台的账目。canDeduct 为 false 表示用户的余额不够扣。返回做了什么 */
async function settle(advice: string, orderNo: string, book: Payment[], { choose, habit, canDeduct = true }: { choose: "退款" | "补"; habit: Habit; canDeduct?: boolean }): Promise<string[]> {
  const did: string[] = [];
  const note = habit.numbered ? `处理 ${orderNo}` : "忘了写";
  const change = async (amount: number): Promise<void> => {
    if (amount !== 0) {
      await adjust(amount, note);
      did.push(`调整 ${amount}`);
    }
  };
  const remark = async (): Promise<void> => {
    if (habit.marks) await mark(orderNo, paidTotal(book) > 0 ? "received" : "reclaimed");
  };
  const live = book.filter(({ fen, refunded }) => refunded === 0 && fen > 0);
  if (/弄清楚现在实际留给用户多少/.test(advice)) {
    if (kept() !== paidTotal(book)) await change(paidTotal(book) - kept());
    await remark();
    return did;
  }
  if (live.length === 0) return did; // 没有收到钱、已经退款，或只退了一部分的：建议说标记为已处理即可
  if (/两笔都没有退的，先退掉其中一笔/.test(advice) && live.length > 1) {
    live.pop()!.refunded = 1000;
    did.push("退掉一笔");
  }
  const [, amount] = /用“调整余额”补回 (\d+) 积分/.exec(advice) ?? [];
  if (!/二选一/.test(advice) || !amount) return did;
  if (choose === "补") {
    await change(Number(amount));
    await remark();
    return did;
  }
  const [step, , leftover, limit] = /在支付平台退款(，退款前先把还留给用户的 (\d+) 积分扣回，备注写上订单号；扣不回的，只退已扣回部分对应的钱（([\d.]+) 元）)?/.exec(advice) ?? [];
  assert.ok(step, advice);
  if (leftover && !canDeduct) {
    live[0].refunded = Math.round(Number(limit) * 100);
  } else {
    if (leftover) await change(-Number(leftover));
    live[0].refunded = 1000;
  }
  did.push(`平台退款 ${live[0].refunded}`);
  await remark();
  return did;
}

/** 两位管理员先后照做，第二位不能再动积分 */
async function settleTwice(label: string, read: () => Promise<string>, orderNo: string, habit: Habit, truth: { received: boolean; owed: number }): Promise<void> {
  const first = await read();
  const did = await follow(first, orderNo, habit, truth);
  assert.equal(kept(), truth.owed, `${label}：第一位照做之后应当留下 ${truth.owed}，做了 ${did.join("、") || "什么都没做"}\n${first}`);
  const second = await read();
  const again = await follow(second, orderNo, habit, truth);
  assert.equal(kept(), truth.owed, `${label}：第二位又做了一次 ${again.join("、")}\n${second}`);
}

test("money that never came is taken back exactly once, whatever was done before", async () => {
  await configure();
  const sources: Array<[string, State, (orderNo: string) => () => Promise<string>]> = [
    ["核对：未付款", "signed", (no) => checked(no, "unpaid")],
    ["核对：已退款（担保）", "vouched", (no) => checked(no, "abnormal")],
    ["核对：已退款（平台确认过）", "confirmed", (no) => checked(no, "abnormal")],
    ["核对：换过收款账户", "signed", (no) => checked(no, "merchant_changed")],
    ["交易号重复", "vouched", (no) => recorded("trade_no_reused", no, { tradeNo: "T1", relatedOrderNo: "OTHER" })],
  ];
  for (const [source, state, reader] of sources) {
    for (const [done, prepare] of Object.entries(past)) {
      for (const habit of habits) {
        const orderNo = await orderIn(state);
        await prepare(orderNo);
        await settleTwice(`${source}／${done}／${habit.name}`, reader(orderNo), orderNo, habit, { received: false, owed: 0 });
      }
    }
  }
});

test("credits taken back by mistake are given back exactly once, and only as many as were taken", async () => {
  await configure();
  const sources: Array<[string, State, (orderNo: string) => () => Promise<string>]> = [
    ["核对：已付款", "confirmed", (no) => checked(no, "paid")],
    ["扣回后平台确认", "confirmed", (no) => recorded("reclaimed_payment", no, { tradeNo: "T1" })],
    // 到账的 T1 已经退款、积分扣回，用户又真的付了 T2
    ["又收到一笔付款", "confirmed", (no) => recorded("duplicate_payment", no, { otherTradeNo: "T1" })],
    ["又收到一笔付款（平台都没有确认）", "signed", (no) => recorded("duplicate_payment", no, { otherTradeNo: "T1" })],
    ["两个编号需要比对（担保）", "vouched", (no) => recorded("manual_trade_mismatch", no, { otherTradeNo: "T1" })],
  ];
  for (const [source, state, reader] of sources) {
    for (const [done, prepare] of Object.entries(past)) {
      for (const habit of habits) {
        const orderNo = await orderIn(state);
        await prepare(orderNo);
        await settleTwice(`${source}／${done}／${habit.name}`, reader(orderNo), orderNo, habit, { received: true, owed: 1000 });
      }
    }
  }
});

test("whichever way a payment confirmed after clawing back is settled, the user keeps what was really paid for", async () => {
  await configure();
  const taken: typeof past = {
    ...Object.fromEntries(["全部扣回没有标记", "全部扣回并标记", "扣了没写订单号只标记", "只扣了一部分", "备注写了两个订单号并标记", "扣回标记后补回写了两个订单号忘了改标记", "扣回后补回写了两个订单号没有标记", "标记已收款之后又扣回写了两个订单号"].map((name) => [name, past[name]])),
    只扣了一部分并标记: async (no) => (await adjust(-300, `扣回 ${no}`), mark(no, "reclaimed", "余额不够")),
    只扣了一部分没写订单号只标记: async (no) => (await adjust(-300, "忘了写"), mark(no, "reclaimed")),
  };
  // T1 是到账的那一笔。平台后来确认的可能就是它，也可能是用户又付的 T2，而 T1 早已退款
  const sources: Array<[string, () => Payment[], (orderNo: string) => () => Promise<string>]> = [
    ["扣回后平台确认", () => [{ number: "T1", fen: 1000, refunded: 0 }], (no) => recorded("reclaimed_payment", no, { tradeNo: "T1" })],
    ["又付了一笔", () => [{ number: "T1", fen: 1000, refunded: 1000 }, { number: "T2", fen: 1000, refunded: 0 }], (no) => recorded("duplicate_payment", no, { otherTradeNo: "T1" })],
    ["需要比对", () => [{ number: "T1", fen: 0, refunded: 0 }, { number: "T2", fen: 1000, refunded: 0 }], (no) => recorded("manual_trade_mismatch", no, { otherTradeNo: "T1" })],
    ["付了两笔都没有退", () => [{ number: "T1", fen: 1000, refunded: 0 }, { number: "T2", fen: 1000, refunded: 0 }], (no) => recorded("duplicate_payment", no, { otherTradeNo: "T1" })],
  ];
  for (const [source, payments, reader] of sources) {
    for (const [done, prepare] of Object.entries(taken)) {
      for (const choose of ["退款", "补"] as const) {
        for (const habit of habits) {
          for (const canDeduct of choose === "退款" ? [true, false] : [true]) {
            const orderNo = await orderIn("confirmed");
            await prepare(orderNo);
            const book = payments();
            const read = reader(orderNo);
            const label = `${source}／${done}／选${choose}／${habit.name}${canDeduct ? "" : "／余额不够扣"}`;
            const first = await read();
            const did = await settle(first, orderNo, book, { canDeduct, choose, habit });
            assert.equal(kept(), paidTotal(book), `${label}：平台实际收着 ${paidTotal(book)}，做了 ${did.join("、") || "什么都没做"}\n${first}`);
            const second = await read();
            const again = await settle(second, orderNo, book, { canDeduct, choose, habit });
            assert.ok(kept() === paidTotal(book) && again.length === 0, `${label}：第二位又做了 ${again.join("、")}\n${second}`);
          }
        }
      }
    }
  }
});

test("refunding while the user still holds credits says how much to take back first, or how little to refund", async () => {
  await configure();
  const orderNo = await orderIn("confirmed");
  await adjust(-300, `扣回 ${orderNo}`);
  await mark(orderNo, "reclaimed", "余额不够");
  const step = "在支付平台退款，退款前先把还留给用户的 700 积分扣回，备注写上订单号；扣不回的，只退已扣回部分对应的钱（3.00 元）";
  for (const reason of ["reclaimed_payment", "duplicate_payment", "manual_trade_mismatch"] as const) {
    const text = await recorded(reason, orderNo, { otherTradeNo: "T1" })();
    assert.ok(text.includes(step) && text.includes("已经退款、而且还留给用户的 700 积分也已经扣回的，或者只退了已扣回部分对应的钱（3.00 元）的，把这条记录标记为已处理即可"), text);
    assert.ok(!/(，|；)(都)?已经退款的，把这条/.test(text), text);
  }
  // 作废时给的退款办法、重新核对时提到的另一笔也一样
  assert.ok(adviseBeforeRefund(rowOf(orderNo)).endsWith(`钱还没有退的，${step}`), adviseBeforeRefund(rowOf(orderNo)));
  recorded("duplicate_payment", orderNo, { otherTradeNo: "T1" });
  const other = await checked(orderNo, "abnormal")();
  assert.ok(other.includes(`还出现过别的交易号（T2），也要核对：只要有一笔已付款、没有退款，就不要再扣积分，用户付了钱而没有得到全部积分。二选一，只能做一样：补回扣掉的 300 积分，备注写上订单号，再把标记改为“已核实收款”；或者${step}`), other);
  // 实际收到的钱比留下的积分还少：扣不回就不能退
  const less = await recorded("amount_mismatch", orderNo, { amount: "5" })();
  assert.match(less, /积分已经扣回，不要再调整。钱还没有退的，在支付平台退款，退款前先把还留给用户的 700 积分扣回，备注写上订单号；扣不回的，就不要退款/);
  // 不能整除时按对用户多留的算，不多退
  const odd = await orderIn("confirmed");
  run("UPDATE recharge_orders SET credits = 70, credits_per_yuan = 7 WHERE order_no = ?", odd);
  await adjust(-20, odd);
  assert.match(await recorded("reclaimed_payment", odd)(), /还留给用户的 50 积分扣回，备注写上订单号；扣不回的，只退已扣回部分对应的钱（2\.85 元）/);
});

test("credits kept for the payment that was not refunded are neither given again nor refunded", async () => {
  await configure();
  for (const marks of [true, false]) {
    // 付了两笔，第二笔补成积分；第一笔退款后照建议扣回 1000：用户留 1000，真付款也只剩一笔
    const orderNo = await orderIn("signed");
    const read = recorded("duplicate_payment", orderNo, { otherTradeNo: "T1" });
    await adjust(1000, `第二笔换成积分 ${orderNo}`);
    const before = await checked(orderNo, "abnormal")();
    assert.match(before, /两笔都已付款、没有退款的，不要扣积分；只有一笔时，把多出来的 1000 积分扣回，备注写上订单号。每一笔都没有收到钱、或者都已经退款时，把留给用户的 2000 积分全部扣回，备注写上订单号，再把这笔订单标记为“已扣回”/);
    await adjust(-1000, `第一笔已退款 ${orderNo}`);
    if (marks) await mark(orderNo, "reclaimed");
    const book = [{ number: "T1", fen: 1000, refunded: 1000 }, { number: "T2", fen: 1000, refunded: 0 }];
    for (const text of [await read(), await checked(orderNo, "abnormal")(), await checked(orderNo, "paid")()]) {
      assert.ok(!/没有得到(全部)?积分|二选一|补回 \d|用“调整余额”补/.test(text), text);
      assert.deepEqual(await settle(text, orderNo, book, { choose: "补", habit: habits[0] }), []);
    }
    assert.match(await read(), /合计还留给用户 1000 积分.*另一笔已经补成积分的，不要再补，也不要再退款/);
    assert.match(await checked(orderNo, "abnormal")(), /合计还留给用户 1000 积分：另一笔已付款、没有退款，而且已经补成积分的，不要再补，也不要再退款。.*每一笔都没有收到钱、或者都已经退款时，才?把留给用户的 1000 积分全部扣回/);
    assert.equal(kept(), paidTotal(book));
  }
  // 扣回之后平台又说到账的那一笔也收到了：只有两笔都还在时才差一份
  const both = await orderIn("confirmed");
  await adjust(1000, `第二笔换成积分 ${both}`);
  await adjust(-1000, `第一笔没有收到 ${both}`);
  await mark(both, "reclaimed");
  // 要退第一笔时，留下的 1000 是给第二笔的，不能叫人扣掉
  assert.match(adviseBeforeRefund(rowOf(both)), /钱还没有退的，在支付平台退款，只退已经扣回的那部分对应的钱$/);
  assert.match(await recorded("reclaimed_payment", both, { tradeNo: "T1" })(), /不要再补，也不要再退款。只有支付平台后台有两笔已付款、都没有退款时，才还差 1000 积分：补上，或者退掉其中一笔，只能做一样/);
});

test("a restored amount noted under two orders is never turned into a definite number to give again", async () => {
  await configure();
  const orderNo = await orderIn("confirmed");
  await past.全部扣回并标记(orderNo);
  await adjust(1000, `补回 ${orderNo} 和 ${createOrderNo()}`);
  for (const read of [recorded("reclaimed_payment", orderNo, { tradeNo: "T1" }), checked(orderNo, "paid"), recorded("duplicate_payment", orderNo, { otherTradeNo: "T1" })]) {
    const text = await read();
    assert.ok(/另有备注同时写着别的订单号的调整增加了 1000.*弄清楚现在实际留给用户多少.*相符就不要再动积分，也不要再退款/.test(text) && !/补回 \d/.test(text), text);
  }
  assert.equal(kept(), 1000);
});

test("a payment that could not be credited is made up for once, after voiding the order", async () => {
  await configure();
  const before: Record<string, (orderNo: string) => Promise<void>> = { 什么都没做: async () => undefined, 已经补过: (no) => adjust(1000, `补 ${no}`) };
  const sources: Array<[string, State[], (orderNo: string) => () => Promise<string>, number]> = [
    ["金额不符", ["pending", "voided"], (no) => recorded("amount_mismatch", no, { amount: "7.5" }), 750],
    ["作废后收到付款", ["voided"], (no) => recorded("voided_payment", no), 1000],
    ["平台后来显示已付款", ["pending", "voided"], (no) => recorded("platform_denied", no), 1000],
    ["更换前的账户", ["voided"], (no) => recorded("merchant_changed", no), 1000],
    ["订单已被清理", ["missing"], (no) => recorded("order_not_found", no, { userId: null }), 0],
  ];
  for (const [source, states, reader, credits] of sources) {
    for (const state of states) {
      for (const [done, prepare] of Object.entries(before)) {
        const orderNo = await orderIn(state);
        await prepare(orderNo);
        const read = reader(orderNo);
        const first = await read();
        // 没有订单的不知道该补多少，建议里不写数
        if (credits === 0 && done === "什么都没做") {
          assert.match(first, /二选一，只能做一样：在.*退款，或者用“调整余额”补积分，备注写上订单号/, `${source} ${state}`);
          await adjust(1000, `补 ${orderNo}`);
          if (state === "pending") await voidOrder(admin, orderNo);
        } else {
          await follow(first, orderNo, habits[1], { received: true, owed: 1000 });
        }
        const owed = done === "已经补过" || credits === 0 ? 1000 : credits;
        assert.equal(kept(), owed, `${source}／${state}／${done}\n${first}`);
        assert.ok(state === "missing" || rowOf(orderNo).voided_at, `${source}／${state}：补过积分的订单要作废\n${first}`);
        const second = await read();
        assert.match(second, new RegExp(`增加了 ${owed}，合计给了用户 ${owed} 积分.*已经补过积分，不要再补，也不要再退款`), `${source}／${state}／${done}`);
        assert.ok(!second.includes("作废”这笔订单"), `已经作废的不用再作废\n${second}`);
        await follow(second, orderNo, habits[1], { received: true, owed });
        assert.equal(kept(), owed);
      }
    }
  }
});

test("a different amount on a credited order is settled to what was really paid, in either direction", async () => {
  await configure();
  for (const [amount, target] of [["5", 500], ["12.5", 1250]] as const) {
    for (const [done, prepare] of Object.entries({ 什么都没做: past.什么都没做, 只扣了一部分: past.只扣了一部分, 扣错又补回: past.扣错又补回 })) {
      const orderNo = await orderIn("vouched");
      await prepare(orderNo);
      const read = recorded("amount_mismatch", orderNo, { amount });
      await settleTwice(`${amount} 元／${done}`, read, orderNo, habits[1], { received: true, owed: target });
      assert.match(await read(), new RegExp(`相当于 ${target} 积分.*与实际收到的相符，不要再调整`));
    }
  }
  // 干脆全部退掉的，不能又叫人按金额补一部分
  const orderNo = await orderIn("vouched");
  await past.全部扣回并标记(orderNo);
  const read = recorded("amount_mismatch", orderNo, { amount: "5" });
  await settleTwice("全部退掉", read, orderNo, habits[0], { received: true, owed: 0 });
  assert.match(await read(), /积分已经扣回，不要再调整。钱还没有退的，在支付平台退款，然后/);
  // 调整时备注漏写了订单号，靠标记：之后不再叫人调整。积分流水里看不出来，因此没有标记时只能提醒
  for (const [amount, change] of [["5", -500], ["25", 1500]] as const) {
    const unseen = await orderIn("vouched");
    await mark(unseen, "received"); // 记录出现之前的标记说的不是金额
    const readUnseen = recorded("amount_mismatch", unseen, { amount });
    await settleTwice(`${amount} 元／备注漏写`, readUnseen, unseen, habits[2], { received: true, owed: 1000 + change });
    assert.match(await readUnseen(), /已经标记为“已核实收款”，不要再调整，把这条记录标记为已处理即可/);
    // 标记之后又动过积分的，重新按数字说话
    await adjust(-100, unseen);
    assert.match(await readUnseen(), /用“调整余额”|弄清楚现在实际留给用户多少/);
  }
  // 平台没有给出能认的金额：不猜数
  const unclear = await recorded("amount_mismatch", await orderIn("vouched"), { amount: "很多" })();
  assert.ok(/付款记录里是 很多 元/.test(unclear) && !/“调整余额”(补上|扣回) \d/.test(unclear), unclear);
});

/** 建议里写死的数必须与用户实际留下的积分对得上；对不上的情况（备注没写订单号等）只能不写数 */
function assertNumbers(text: string, label: string): void {
  const expected: Array<[RegExp, number]> = [
    [/退款前先把还留给用户的 (-?\d+) 积分扣回/, kept()], [/把留给用户的 (-?\d+) 积分全部扣回/, kept()], [/把多出来的 (-?\d+) 积分扣回/, kept() - 1000], [/补回扣掉的 (-?\d+) 积分/, 1000 - kept()],
  ];
  for (const [pattern, amount] of expected) {
    const written = pattern.exec(text)?.[1];
    assert.ok(written === undefined || (Number(written) === amount && amount > 0), `应当是 ${amount}：${label}`);
  }
}

test("whatever the reason, the order and what was done before, no number in the advice exceeds what is left to do", async () => {
  await configure();
  const unpaid: typeof past = {
    什么都没做: async () => undefined, 已经补过: (no) => adjust(1000, `补 ${no}`), 补过一部分: (no) => adjust(400, `补 ${no}`),
    补错又扣掉: async (no) => (await adjust(1000, no), adjust(-1000, `更正 ${no}`)), 补的备注写了两个订单号: (no) => adjust(1000, `补 ${no}、${createOrderNo()}`),
  };
  let seen = 0;
  for (const state of ["pending", "voided", "missing", "signed", "vouched", "confirmed"] as const) {
    const isPaid = !["pending", "voided", "missing"].includes(state);
    for (const [done, prepare] of Object.entries(isPaid ? past : unpaid)) {
      const orderNo = await orderIn(state);
      await prepare(orderNo);
      for (const reason of rechargeActionReasons) {
        recorded(reason, orderNo, { amount: reason === "amount_mismatch" ? "5" : "10", relatedOrderNo: "OTHER", otherTradeNo: "T1", userId: null });
        const { id } = db.getDb().prepare("SELECT id FROM recharge_events").get() as { id: string };
        const event = readEvent(db.getDb(), id);
        assert.ok(event);
        const text = adviseOnEvent(event, state === "missing" ? null : rowOf(orderNo));
        const label = `${reason}／${state}／${done}，用户现在留有 ${kept()}\n${text}`;
        assertNumbers(text, label);
        assert.ok(text.length > 20 && text.includes("标记为已处理") && !/undefined|null|NaN|。。|，，/.test(text), label);
        const amountOf = (verb: string) => Number(new RegExp(`用“调整余额”${verb} (\\d+) 积分`).exec(text)?.[1] ?? 0);
        if (/使合计等于 500/.test(text)) {
          assert.equal(kept() + amountOf("补上") - amountOf("扣回"), 500, label);
        } else {
          assert.ok(amountOf("扣回") <= Math.max(0, kept()), `扣得比留给用户的还多：${label}`);
          assert.ok(amountOf("补回") === 0 || amountOf("补回") === 1000 - kept(), `补的不是实际扣掉的：${label}`);
          assert.ok(amountOf("补") === 0 || kept() === 0, `已经补过还要补：${label}`);
        }
        // 已经补过或扣过的，至少要让人看到数字
        assert.ok(done === "什么都没做" || /(增加了|扣减了) \d|标记为“已/.test(text) || !/“调整余额”(扣|补|增加)/.test(text), `没有说明已经做过什么：${label}`);
        seen += 1;
      }
      // 重新核对和作废时的说明也一样，不论这笔订单有没有出现过别的交易号
      for (const others of isPaid ? [[], ["T1", "T2"]] : []) {
        for (const result of ["paid", "unpaid", "abnormal", "mismatch", "unavailable", "merchant_changed"] as const) {
          const text = adviseAfterCheck(rowOf(orderNo), result, others);
          assertNumbers(text, `核对 ${result}／${state}／${done}／${others.length} 个交易号，用户现在留有 ${kept()}\n${text}`);
        }
        assertNumbers(adviseBeforeRefund(rowOf(orderNo)), `退款／${state}／${done}，用户现在留有 ${kept()}\n${adviseBeforeRefund(rowOf(orderNo))}`);
      }
    }
  }
  assert.equal(seen, (3 * Object.keys(past).length + 3 * Object.keys(unpaid).length) * rechargeActionReasons.length);
});

// ---- 数字和措辞 ----

test("the numbers say what was given, added, taken and is still left", async () => {
  await configure();
  const say = async (done: keyof typeof past, result: RechargeCheckResult = "abnormal") => {
    const orderNo = await orderIn("confirmed");
    await past[done](orderNo);
    return checked(orderNo, result)();
  };
  assert.match(await say("什么都没做"), /这笔订单共 1000 积分，已经到账。.*扣回 1000 积分/);
  assert.match(await say("只扣了一部分"), /共 1000 积分，已经到账；.*扣减了 300，合计还留给用户 700 积分.*之前只扣回了一部分，还差 700 积分：用“调整余额”扣回 700 积分/);
  assert.match(await say("只扣了一部分", "paid"), /补回 300 积分（实际扣掉的数，不是订单的积分数）/);
  assert.match(await say("先多给一份又扣掉"), /增加了 1000、扣减了 1000，合计还留给用户 1000 积分.*先在积分流水里搜这个订单号.*最多 1000 积分/);
  assert.match(await say("备注写了两个订单号并标记"), /另有备注同时写着别的订单号的调整扣减了 1000，分不清有多少属于这一笔.*不要再扣/);
  assert.equal(await say("扣回标记后补回并改了标记", "paid"), "");
  assert.equal(await say("扣回补回并标记但补回没写订单号", "paid"), "", "以“已核实收款”的标记为准");
  assert.match(await say("扣回标记后补回忘了改标记", "paid"), /积分已经补回，不要再补，只把这笔订单的标记改为“已核实收款”/);
  assert.match(await say("扣了没写订单号只标记", "paid"), /弄清楚现在实际留给用户多少（到账的 1000，加上补的，减去扣的）.*每笔对应 1000 积分。相符就不要再动积分/);
  // 重复扣过的看得出来
  const orderNo = await orderIn("confirmed");
  await adjust(-1000, orderNo);
  await adjust(-1000, orderNo);
  assert.match(await checked(orderNo, "abnormal")(), /合计多扣了 1000 积分.*还多扣了 1000 积分，请核对是不是重复扣了/);
  // 余额不够、只扣了一部分就标记的：尊重这个结论，但写明还差多少
  const partial = await orderIn("confirmed");
  await adjust(-300, partial);
  await mark(partial, "reclaimed", "余额只有这么多");
  assert.match(await checked(partial, "abnormal")(), /备注：“余额只有这么多”。已经标记为“已扣回”，不要再扣。还有 700 积分没有扣回/);
});

test("an adjustment noted under two orders is not counted for either, and says so until an admin decides", async () => {
  await configure();
  const [first, second] = [await orderIn("confirmed"), await orderIn("confirmed")];
  run("UPDATE users SET credit_balance = ? WHERE id = ?", String(base + 2000), alice);
  await adjust(-2000, `两笔都退款 ${first}、${second}`);
  for (const orderNo of [first, second]) {
    const text = await checked(orderNo, "abnormal")();
    assert.ok(/扣减了 2000，分不清有多少属于这一笔.*已经扣回的不要再扣，直接标记为“已扣回”/.test(text) && !/扣回 \d+ 积分/.test(text), text);
    await mark(orderNo, "reclaimed");
    assert.match(await checked(orderNo, "abnormal")(), /已经标记为“已扣回”，不要再扣$/);
  }
  assert.equal(kept(), 0);
  // 写着这个订单号、却调整在别的用户名下的，不能当成已经扣过
  const mine = await orderIn("confirmed");
  assert.equal((await send(adminCreditsRoute.POST, admin, { method: "POST", params: { id: bob }, body: { amount: 1000, note: mine } })).status, 200);
  assert.equal((await send(adminCreditsRoute.POST, admin, { method: "POST", params: { id: bob }, body: { amount: -1000, note: mine } })).status, 200);
  assert.match(await checked(mine, "abnormal")(), /这笔订单共 1000 积分，已经到账。.*用“调整余额”扣回 1000 积分/);
  // 前后还有别的数字、或把交易号也写进备注的，不受影响
  const plain = await orderIn("confirmed");
  await adjust(-1000, `订单${plain}，交易号 2026122422001448881234567890，退 10.00 元`);
  assert.match(await checked(plain, "abnormal")(), /扣减了 1000，合计还留给用户 0 积分.*积分已经全部扣回，不要再扣/);
});

test("with two trade numbers, the advice says which one must not be refunded", async () => {
  await configure();
  const keep = /不要直接退款.*只有一条就不用退款；有两条才退掉多付的一笔，也就是交易号不是 T1 的那一条，不要退到账的 T1/;
  for (const reason of ["duplicate_payment", "manual_trade_mismatch"] as const) {
    const orderNo = await orderIn("confirmed");
    const read = recorded(reason, orderNo, { otherTradeNo: "T1" });
    assert.match(await read(), keep);
    assert.match(await read(), /（T1 和 T2）/);
    // 平台后来确认的是这条记录里的编号：订单现在的交易号变了，仍然说得清是哪两个、哪一个不能退
    run("UPDATE recharge_orders SET trade_no = 'T2' WHERE order_no = ?", orderNo);
    assert.match(await read(), /（T1 和 T2）.*交易号不是 T2 的那一条，不要退到账的 T2/);
    // 多付的一笔已经换成积分
    run("UPDATE recharge_orders SET trade_no = 'T1' WHERE order_no = ?", orderNo);
    await adjust(1000, `第二笔换成积分 ${orderNo}`);
    assert.match(await read(), /增加了 1000，合计还留给用户 2000 积分。另一笔已经补成积分的，不要再补，也不要再退款/);
  }
  // 两条都没有收到钱的，要去扣积分，不是标记了事
  assert.match(await recorded("duplicate_payment", await orderIn("signed"), { otherTradeNo: "T1" })(), /一条都没有收到钱时，对这笔订单点“重新核对”/);
  // 积分已经扣回：第二笔的钱不能不了了之
  const taken = await orderIn("confirmed");
  await past.全部扣回并标记(taken);
  assert.match(await recorded("duplicate_payment", taken, { otherTradeNo: "T1" })(), /只要还有一笔已付款、没有退款，用户就付了钱而没有得到全部积分.*把它在支付平台退款；或者用“调整余额”补回 1000 积分/);
  // 编号只有一个（旧记录）：至少不会叫人退掉到账的那笔
  assert.match(await recorded("duplicate_payment", await orderIn("confirmed"), { tradeNo: "t1" })(), /T1 就是到账的那一笔，不要退它/);
});

test("when the credited payment was refunded, another payment for the same order is not forgotten", async () => {
  await configure();
  const orderNo = await orderIn("confirmed");
  recorded("duplicate_payment", orderNo, { otherTradeNo: "T1" });
  run("UPDATE recharge_events SET resolved_at = '2026-01-01'"); // 管理员退掉的是到账的那一笔，然后标记了已处理
  assert.match(await checked(orderNo, "abnormal")(), /还出现过别的交易号（T2），也要核对：只要有一笔已付款、没有退款，用户就付过钱，不要扣积分/);
  await past.全部扣回并标记(orderNo);
  assert.match(await checked(orderNo, "abnormal")(), /（T2），也要核对：只要有一笔已付款、没有退款，就不要再扣积分，用户付了钱而没有得到全部积分。二选一，只能做一样：补回扣掉的 1000 积分，备注写上订单号.*或者在支付平台退款/);
  const alone = await orderIn("confirmed");
  assert.ok(!(await checked(alone, "abnormal")()).includes("别的交易号"));
});

test("order numbers of other systems are never looked up in the notes, however short they are", async () => {
  await configure();
  await adjust(200, "补偿 100 张图失败");
  await adjust(500, "活动赠送");
  for (const orderNo of ["100", "", "1", "ABC-1", "1".repeat(31), "1".repeat(33)]) {
    const text = await recorded("order_not_found", orderNo, { userId: null })();
    assert.ok(/本站没有这笔订单.*二选一，只能做一样/.test(text) && !/已经补过积分，不要再补|流水里备注带/.test(text), `${JSON.stringify(orderNo)} ${text}`);
  }
});

test("the advice uses the site's own name for credits everywhere", async () => {
  await configure();
  db.setAppSetting("credit_unit", "灵石");
  const texts: string[] = [];
  for (const state of ["pending", "voided", "signed", "vouched", "confirmed"] as const) {
    const isPaid = !["pending", "voided"].includes(state);
    for (const prepare of isPaid ? Object.values(past) : [past.什么都没做, (no: string) => adjust(1000, no), (no: string) => adjust(1000, `${no} ${createOrderNo()}`)]) {
      const orderNo = await orderIn(state);
      await prepare(orderNo);
      for (const reason of rechargeActionReasons) texts.push(await recorded(reason, orderNo, { amount: "5", relatedOrderNo: "OTHER", otherTradeNo: "T1" })());
      if (isPaid) texts.push(await checked(orderNo, "abnormal")(), await checked(orderNo, "paid")(), adviseBeforeRefund(rowOf(orderNo)));
      else texts.push(describeWayOut(rowOf(orderNo)), warnBeforeCredit(rowOf(orderNo)));
    }
  }
  assert.deepEqual(texts.filter((text) => text.includes("积分")), []);
  assert.ok(texts.some((text) => /共 1000 灵石.*先在灵石流水里搜这个订单号/.test(text)));
});

test("an order whose own payment the platform confirmed later is not punished for a number typed wrong", async () => {
  await configure();
  const orderNo = await orderIn("vouched");
  const read = recorded("trade_no_reused", orderNo, { tradeNo: "T1", relatedOrderNo: "OTHER" });
  assert.match(await read(), /T1 也属于订单 OTHER.*它自己有已付款、没有退款的记录，就不要扣积分；确实没有，用“调整余额”扣回 1000 积分/);
  run("UPDATE recharge_orders SET trade_no = 'T6', confirmed_at = '2026-12-24' WHERE order_no = ?", orderNo);
  const text = await read();
  assert.ok(/它自己的付款（交易号 T6）已经由支付平台确认，不要扣积分/.test(text) && !text.includes("调整余额"), text);
});
