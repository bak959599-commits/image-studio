// 充值到账：核对平台给出的付款结果，加积分，记录对不上的通知。
//
// 因为付款而增加积分只有 creditOrder 一个地方。平台的通知和主动查单都先经过 judge 核对，未经平台核对的线下入账
// 则直接指定订单（见 lib/recharge-check.ts）；最后都由 creditOrder 在写事务里用条件更新保证只加一次。
import { insertEntry } from "./credit-ledger";
import { atomic, getDb, getRechargeSettings, getUserById, nowIso } from "./db";
import { epay, paidTradeStatus } from "./epay";
import type { EpayNotice } from "./epay";
import { formatFen, parseGatewayAmount } from "./money";
import { isCurrentAccount } from "./recharge-settings";
import { isReclaimed } from "./recharge-standing";
import {
  clearDuplicateEvent,
  clearPreviousAccountEvents,
  clearSettledEvents,
  clip,
  confirmPayment,
  findTradeNoUse,
  hasEvent,
  isEventFresh,
  isUnverifiedQuotaUsed,
  markOrderPaid,
  noteTradeNo,
  readOrder,
  recordEvent,
} from "./recharge-store";
import type { EventInput, ManualProof, RechargeOrderRow } from "./recharge-store";
import type { RechargeEventReason, RechargeSource } from "./recharge-types";

/** 每分钟最多记录多少条与真实订单无关的伪造通知，防止公开接口被用来写满数据库 */
const maxForgedEventsPerMinute = 60;

type Database = ReturnType<typeof getDb>;

/** 唯一会因为付款而增加积分的地方。返回 false 表示已经到账或已经作废，没有加积分 */
export function creditOrder(
  database: Database, order: RechargeOrderRow, input: { tradeNo: string; source: RechargeSource; unconfirmedReason?: string; manual?: ManualProof },
): boolean {
  const { manual, source, tradeNo, unconfirmedReason } = input;
  if (!markOrderPaid(database, { orderNo: order.order_no, tradeNo, source, paidAt: nowIso(), unconfirmedReason, manual })) {
    return false;
  }
  // 用户能看到这条说明：管理员填的编号和备注只留在订单里
  const detail = `¥${formatFen(order.amount_fen)}（${order.pay_type_label}），订单号 ${order.order_no}`;
  insertEntry(database, {
    userId: order.user_id,
    type: "topup",
    balanceDelta: order.credits,
    note: manual ? `自助充值（管理员核实）${detail}` : `自助充值 ${detail}，平台交易号 ${tradeNo || "无"}`,
    actorId: manual?.actor.id,
    rechargeOrderNo: order.order_no,
  });
  if (manual) {
    clearPreviousAccountEvents(database, order.order_no);
  } else {
    clearSettledEvents(database, order.order_no, tradeNo);
  }
  return true;
}

type Verdict =
  | { kind: "credit"; order: RechargeOrderRow }
  /** 已经到账。confirms 为 true 表示有新的内容要记下：平台第一次确认这笔订单，或第一次给出它的交易号 */
  | { kind: "settled"; order: RechargeOrderRow; confirms: boolean }
  /** accepted 为 true 时仍然向平台确认，只是要提醒管理员 */
  | { kind: "report"; reason: RechargeEventReason; order: RechargeOrderRow | null; accepted: boolean };

/** 核对一笔来自平台的付款结果，只读。confirmed 表示平台查单确认过，否则只有签名 */
export function judge(database: Database, notice: EpayNotice, confirmed: boolean): Verdict {
  const order = readOrder(database, notice.orderNo);
  const report = (reason: RechargeEventReason, accepted = false): Verdict => ({ kind: "report", reason, accepted, order });
  const { merchantId } = getRechargeSettings();
  if (notice.merchantId !== merchantId) {
    return report(order?.merchant_id === notice.merchantId ? "merchant_changed" : "merchant_mismatch");
  }
  if (notice.tradeStatus !== paidTradeStatus) {
    return report("not_success");
  }
  if (!order) {
    return report("order_not_found");
  }
  // 订单必须是为这个商户创建的：新商户的签名不能给旧商户的订单入账。
  // 这里不比较网关地址：签名已经证明来自持有当前密钥的平台，平台换域名时旧订单的付款仍然要到账
  if (order.merchant_id !== notice.merchantId) {
    return report("merchant_mismatch");
  }
  if (parseGatewayAmount(notice.money) !== order.amount_fen) {
    return report("amount_mismatch");
  }
  // 平台给已退款的订单重发通知时，状态仍然写成功。作废的订单不加积分，但要回复 success，否则平台会一直重发
  if (order.voided_at) {
    return report("voided_payment", true);
  }
  if (order.status === "paid") {
    // 平台第一次确认这笔订单。之前记下的交易号没有确认过，与它不同也不能说明付了两次
    if (confirmed && !order.confirmed_at) {
      return { kind: "settled", order, confirms: true };
    }
    const tradeNo = clip(notice.tradeNo);
    // 已有的交易号和这次的不同：用户为同一笔订单付了两次，需要退款
    return order.trade_no && tradeNo && order.trade_no !== tradeNo
      ? report("duplicate_payment", true)
      : { kind: "settled", order, confirms: !order.trade_no && tradeNo !== "" };
  }
  return getUserById(order.user_id) ? { kind: "credit", order } : report("user_missing");
}

/**
 * 处理一笔可以相信的付款结果：平台查单确认的，或签名有效、而且没有办法向平台核对的通知（见 lib/recharge-check.ts）。
 * 后一种要给出 unconfirmedReason，说明为什么没有得到确认：照常入账，但标记为“平台未确认”。
 * confirmsOther 表示平台确认了这笔订单的另一个交易号，而没有单独确认这一个：不能断定付了两次，记为需要比对。
 * 返回 true 表示已经处理完，平台不必再发：已到账，或已作废。
 * 先只读判断：重放同一个通知不会占用写锁；需要写入时在事务里重新判断一次。
 */
export function settlePayment(notice: EpayNotice, source: RechargeSource, unconfirmedReason?: string, confirmsOther = false): boolean {
  const confirmed = unconfirmedReason === undefined;
  const tradeNo = clip(notice.tradeNo);
  const eventOf = (reason: RechargeEventReason, userId: string | null, extra: Partial<EventInput> = {}): EventInput => ({
    reason, source, verified: true, userId, orderNo: notice.orderNo, tradeNo: notice.tradeNo, amount: notice.money,
    merchantId: notice.merchantId, tradeStatus: notice.tradeStatus, ...extra,
  });
  const reportOf = ({ order, reason }: Extract<Verdict, { kind: "report" }>): EventInput => {
    if (reason !== "duplicate_payment") {
      return eventOf(reason, order?.user_id ?? null);
    }
    const otherTradeNo = order?.trade_no;
    // 已经记为需要比对的，再来时仍是同一件事
    return confirmsOther || hasEvent(getDb(), "manual_trade_mismatch", notice.orderNo, tradeNo)
      ? eventOf("manual_trade_mismatch", order?.user_id ?? null, { otherTradeNo, detail: `支付平台确认的是 ${otherTradeNo}，没有单独确认这一个` })
      : eventOf(reason, order?.user_id ?? null, { otherTradeNo });
  };
  const first = judge(getDb(), notice, confirmed);
  if (first.kind === "settled" && !first.confirms) {
    return true;
  }
  if (first.kind === "report" && isEventFresh(getDb(), reportOf(first), nowIso())) {
    return first.accepted;
  }
  return atomic((database) => {
    const verdict = judge(database, notice, confirmed);
    if (verdict.kind === "report") {
      if (verdict.reason === "duplicate_payment" && confirmed) {
        clearSettledEvents(database, notice.orderNo, tradeNo); // 平台之前否认过这一笔，现在确认收到了钱
      }
      recordEvent(database, reportOf(verdict), nowIso());
      return verdict.accepted;
    }
    const { order } = verdict;
    if (verdict.kind === "credit") {
      creditOrder(database, order, { tradeNo, source, unconfirmedReason: unconfirmedReason === undefined ? undefined : clip(unconfirmedReason, 300) });
    } else if (verdict.confirms) {
      if (confirmed) {
        confirmPayment(database, order.order_no, tradeNo, nowIso());
        // 管理员核实没有收到钱、扣回了积分，之后用户又真的付了款：不会再加积分，要让管理员知道
        if (isReclaimed(order)) {
          recordEvent(database, eventOf("reclaimed_payment", order.user_id), nowIso());
        }
        clearDuplicateEvent(database, order.order_no, tradeNo);
      } else {
        noteTradeNo(database, order.order_no, tradeNo);
      }
      clearSettledEvents(database, order.order_no, tradeNo);
      // 平台有好几种编号，管理员很可能填了另一种；也可能是用户又付了一次。之前只凭签名记下的编号同理。需要人来比对
      const known = [order.trade_no, order.manual_trade_no].find((number) => number && number.toLowerCase() !== tradeNo.toLowerCase());
      if (tradeNo && known) {
        recordEvent(database, eventOf("manual_trade_mismatch", order.user_id, { otherTradeNo: known, detail: `到账时的交易号是 ${known}${known === order.trade_no ? "，来自平台的通知" : "，由管理员填写"}` }), nowIso());
      }
    }
    // 平台签过名的付款必须到账，不能因为编号被占用而拒绝；但同一个编号出现在两笔订单上，说明另一笔可能是凭它骗到的线下核实
    const other = (verdict.kind === "credit" || verdict.confirms) && tradeNo ? findTradeNoUse(database, order, tradeNo) : null;
    if (other) {
      const [suspect, owner] = other.manual_trade_no ? [other, order] : [order, other];
      recordEvent(database, eventOf("trade_no_reused", suspect.user_id, { orderNo: suspect.order_no, relatedOrderNo: owner.order_no }), nowIso());
    }
    return true;
  });
}

let forgedWindow = { startedAt: 0, count: 0 };

/** 与真实订单无关的伪造通知：每个进程每分钟只记录有限的条数 */
function takeForgedBudget(): boolean {
  const now = Date.now();
  if (now - forgedWindow.startedAt >= 60_000) {
    forgedWindow = { startedAt: now, count: 0 };
  }
  forgedWindow.count += 1;
  return forgedWindow.count <= maxForgedEventsPerMinute;
}

function recordOnce(event: EventInput): void {
  if (!isEventFresh(getDb(), event, nowIso())) {
    atomic((database) => recordEvent(database, event, nowIso()));
  }
}

const isConfigured = ({ merchantId, merchantKey }: { merchantId: string; merchantKey: string }): boolean => merchantId !== "" && merchantKey !== "";

/** 验签失败的通知。内容不可信，但订单号能对上本站还没有得到平台确认的订单时，很可能是密钥填错或换过商户 */
function recordUnverified(params: URLSearchParams, source: RechargeSource): void {
  const read = (name: string): string => params.get(name) ?? "";
  const settings = getRechargeSettings();
  const orderNo = read("out_trade_no");
  const order = /^\d{32}$/.test(orderNo) ? readOrder(getDb(), orderNo) : null;
  const event: EventInput = {
    reason: "bad_signature", source, verified: false, userId: null, orderNo, tradeNo: read("trade_no"),
    amount: read("money"), merchantId: read("pid"), tradeStatus: read("trade_status"),
  };
  // 担保过、还没有收到过签名有效的通知的也算：密钥可能一直是错的
  const isWaiting = order && !order.voided_at && (order.status === "pending" || (order.paid_via === "manual" && !order.trade_no));
  if (isWaiting) {
    if (!isUnverifiedQuotaUsed(getDb(), order.user_id, nowIso())) {
      const reason = !isCurrentAccount(order, settings) && order.merchant_id === event.merchantId ? "merchant_changed" : "order_bad_signature";
      recordOnce({ ...event, reason, userId: order.user_id });
    }
  } else if (isConfigured(settings) && takeForgedBudget()) {
    recordOnce(event);
  }
}

/** 平台用本站不认识的格式发来通知：只记格式和长度，让管理员知道有东西发来过 */
export function recordUnrecognizedBody(body: { format: string; bytes: number }): void {
  if (isConfigured(getRechargeSettings()) && takeForgedBudget()) {
    recordOnce({
      reason: "unrecognized_body", source: "notify", verified: false, userId: null, orderNo: "", tradeNo: "", amount: "", merchantId: "", tradeStatus: "",
      bodyFormat: clip(body.format), detail: `${clip(body.format) || "没有说明格式"}，${body.bytes} 字节`,
    });
  }
}

/**
 * 验签并解析平台发来的参数。关闭充值后仍然处理：用户可能已经付款。从未配置过商户时没有可以验签的密钥，全部拒绝。
 * 付款链接用的是同一把密钥，用户可以把它原样发来；状态和交易号只有平台才会填写，两个都没有时不是通知，也不留记录。
 */
export function readVerifiedNotice(params: URLSearchParams, source: "notify" | "return"): EpayNotice | null {
  if (!params.has("sign")) {
    return null;
  }
  const settings = getRechargeSettings();
  const notice = isConfigured(settings) ? epay.readNotice(settings, params) : null;
  if (!notice) {
    recordUnverified(params, source);
    return null;
  }
  return notice.tradeStatus === "" && notice.tradeNo === "" ? null : notice;
}

/** 签名说付款成功，平台查单却明确否认。除了提醒管理员，也用来记住平台否认过这笔交易。订单可能之前已经只凭签名到账 */
export function recordDenial(notice: EpayNotice, source: RechargeSource, userId: string, detail: string): void {
  const event: EventInput = {
    reason: "platform_denied", source, verified: true, userId, orderNo: notice.orderNo, tradeNo: notice.tradeNo, amount: notice.money,
    merchantId: notice.merchantId, tradeStatus: notice.tradeStatus, detail,
  };
  if (isEventFresh(getDb(), event, nowIso())) {
    return;
  }
  atomic((database) => {
    const order = readOrder(database, notice.orderNo);
    const tradeNo = clip(notice.tradeNo).toLowerCase();
    // 等待答复期间，平台已经在另一次查单里确认了同一笔交易：这次的否认是过时的
    if (!order?.confirmed_at || (order.trade_no ?? tradeNo).toLowerCase() !== tradeNo) {
      recordEvent(database, event, nowIso());
    }
  });
}
