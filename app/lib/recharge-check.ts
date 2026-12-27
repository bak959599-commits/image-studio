// 向支付平台核对：平台的通知和付款后跳回、用户和管理员的核对，以及管理员对订单的处理（线下核实入账、作废、记下核实结论）。
import { assertActiveAdmin, confirmPassword } from "./admin-security";
import type { SessionActor } from "./auth";
import { CodedError } from "./coded-error";
import { atomic, getDb, getRechargeSettings, getUserById, nowIso } from "./db";
import { canQueryGateway, epay, paidTradeStatus } from "./epay";
import type { EpayNotice } from "./epay";
import { takeRateLimit } from "./rate-limit";
import { getOwnOrder, readOwnOrder, toAdminOrder } from "./recharge";
import { adviseAfterCheck, adviseBeforeRefund, describeTime, describeWayOut, originalPlatform, warnBeforeCredit } from "./recharge-advice";
import type { ConfirmOrderInput, ReviewOrderInput } from "./recharge-schemas";
import { isCurrentAccount } from "./recharge-settings";
import { creditOrder, judge, readVerifiedNotice, recordDenial, settlePayment } from "./recharge-settle";
import { claimQuery, clearSettledEvents, clip, findTradeNoUse, finishQuery, hasEvent, listDenials, listTradeNumbers, markOrderReviewed, markOrderVoided, readOrder } from "./recharge-store";
import type { QueryLimits, RechargeOrderRow } from "./recharge-store";
import type { AdminRechargeOrder, RechargeCheckResult, RechargeOrder, RechargeSource } from "./recharge-types";

/**
 * 向网关查单的上限，concurrent 是全站同时进行的总数：用户最多占 4 个，管理员核对最多占到 5 个，
 * 线下核实入账前的查单总还有一个名额，不会被前两者占满。
 */
export const queryLimits = {
  user: { concurrent: 4, perUserPerMinute: 6, perOrderIntervalMs: 5_000 },
  admin: { concurrent: 5 },
  confirm: { concurrent: 6 },
} satisfies Record<string, QueryLimits>;
/** notice 是处理平台通知前的核对，名额单独计算，不受上面几项影响，也不占用它们 */
type QueryPurpose = keyof typeof queryLimits | "notice";
/** 公开的彩虹源码等通知的答复一共只等 5 秒（2020 版 30 秒），要给网络往返和入账留出时间 */
export const noticeLimits = {
  concurrent: 20,
  /** 名额用完时最多排队等这么久，再不行就回复 fail，等平台重发 */
  waitMs: 1_000,
  /** 查单（按交易号、按订单号两次合计）最多用这么久 */
  queryMs: 3_000,
  /** 从收到通知算起，排队和查单合计不超过这么久 */
  totalMs: 3_500,
  /** 同一笔交易被平台否认过，或已经到账、只等平台确认时，隔这么久才再问一次 */
  repeatMs: 5_000,
};
/** 付款后跳回时，查单合计最多用这么久。必须短于名额自动过期的时间 */
const returnQueryMs = 10_000;
/** 管理员的每个登录每分钟最多重新核对、线下核实各多少次。按登录计：盗用登录的人用完次数，不影响真正的管理员 */
export const adminChecksPerMinute = 20;
/** 用户自己只能核对最近几天的订单，更早的由管理员核对 */
export const userCheckDays = 3;

interface CheckOutcome {
  result: RechargeCheckResult;
  /** 没有确认付款的原因，以及平台的原话。只给管理员看 */
  reason?: string;
  reply?: string;
  /** 平台给出了明确的否定答复，管理员担保也不能入账。值是返回给界面的错误代码 */
  refusal?: string;
}

interface PlatformAnswer extends CheckOutcome {
  /** 平台说已付款时才有，金额和商户号还没有核对。exact 表示说的就是所问的那笔交易 */
  payment?: EpayNotice;
  exact?: boolean;
  /** 平台认得这笔订单，但还没有付款 */
  found?: boolean;
  /** 未付款、已退款等答复说的是哪一条记录，平台没有给出时为空 */
  tradeNo?: string;
  /** 没有得到可以识别的答复时，是哪一种，见 lib/epay.ts */
  cause?: "unreachable" | "unrecognized" | "other_record";
}

let noticeQueries = 0;
const noticeWaiting: Array<(taken: boolean) => void> = [];

/** 占用一个处理通知的名额；都用完时排队，等到为止或超过 waitMs 返回 false */
function takeNoticeSlot(): Promise<boolean> {
  if (noticeQueries < noticeLimits.concurrent) {
    noticeQueries += 1;
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    const finish = (taken: boolean): void => {
      clearTimeout(timer);
      resolve(taken);
    };
    const timer = setTimeout(() => {
      noticeWaiting.splice(noticeWaiting.indexOf(finish), 1);
      finish(false);
    }, noticeLimits.waitMs);
    noticeWaiting.push(finish);
  });
}

function releaseNoticeSlot(): void {
  const next = noticeWaiting.shift();
  if (next) {
    next(true); // 名额直接转交
  } else {
    noticeQueries -= 1;
  }
}

/** 占用一个查单名额再执行，无论结果如何都归还；没有名额时返回 null */
async function withQuerySlot<T>(order: RechargeOrderRow, purpose: QueryPurpose, run: () => Promise<T>): Promise<T | null> {
  if (purpose === "notice") {
    if (!(await takeNoticeSlot())) {
      return null;
    }
    try {
      return await run();
    } finally {
      releaseNoticeSlot();
    }
  }
  const claim = atomic((database) =>
    claimQuery(database, { userId: purpose === "user" ? order.user_id : null, orderNo: order.order_no, now: nowIso(), limits: queryLimits[purpose] }),
  );
  if (!claim) {
    return null;
  }
  try {
    return await run();
  } finally {
    try {
      atomic((database) => finishQuery(database, claim, nowIso()));
    } catch {
      // 数据库繁忙时名额会自动过期，不影响结果
    }
  }
}

/** 向平台提问并解释答复，不占名额，也不看订单现在的状态。给出 tradeNo 时询问这一笔交易 */
async function readPlatform(order: RechargeOrderRow, tradeNo = "", timeoutMs?: number): Promise<PlatformAnswer> {
  const settings = getRechargeSettings();
  // 去问现在的平台只会得到“没有这笔订单”，不能当成没付款
  if (order.merchant_id !== settings.merchantId) {
    return { result: "merchant_changed", reason: "这笔订单属于更换前的收款账户，没有向现在的支付平台查询" };
  }
  if (!settings.gatewayUrl || !settings.merchantKey) {
    return { result: "unavailable", reason: "支付设置不完整，没有向支付平台查询" };
  }
  const answer = await epay.query(settings, order.order_no, tradeNo, timeoutMs);
  if (answer.state === "paid") {
    const { exact, merchantId, money, orderNo, tradeNo: paidTradeNo } = answer;
    return { result: "paid", exact, payment: { merchantId: merchantId ?? settings.merchantId, orderNo, tradeNo: paidTradeNo, money, tradeStatus: paidTradeStatus } };
  }
  const { reason, reply } = answer;
  if (answer.state === "abnormal") {
    return { result: "abnormal", reason, reply, tradeNo: answer.tradeNo, refusal: answer.refused ? "payment_refused" : undefined };
  }
  if (answer.state === "unavailable") {
    return { result: "unavailable", reason, reply, cause: answer.cause };
  }
  const found = answer.state === "unpaid" && answer.found;
  // 商户号相同但网关换过：可能是另一家平台，“没有这笔订单”不可信；认得这笔订单号的一定是原来那家
  if (!found && !isCurrentAccount(order, settings)) {
    return { result: "merchant_changed", reason: "这笔订单是更换网关地址之前创建的，现在的支付平台没有确认付款", reply };
  }
  if (answer.state === "other_order") {
    return { result: "mismatch", reason, reply, refusal: "trade_no_other_order" };
  }
  // 按商户订单号查到的未付款只是提示：有的平台每打开一次付款链接就新建一条记录，查到的不一定是付了款的那条
  return tradeNo && found
    ? { result: "unpaid", found, tradeNo: answer.tradeNo, reason: "支付平台显示这个交易号未付款", reply, refusal: "trade_unpaid" }
    : { result: "unpaid", found, tradeNo: answer.tradeNo, reason: tradeNo ? "支付平台没有这个交易号" : reason, reply };
}

/** 占用一个名额，向平台问一次 */
async function askPlatform(order: RechargeOrderRow, purpose: QueryPurpose, tradeNo = ""): Promise<PlatformAnswer> {
  return (await withQuerySlot(order, purpose, () => readPlatform(order, tradeNo))) ?? { result: "throttled" };
}

const mismatch: CheckOutcome = {
  result: "mismatch", reason: "支付平台确认了付款，但金额或商户与订单不符，或用户已被删除，详见异常通知", refusal: "platform_mismatch",
};

/** 向平台查询一笔还没有得到平台确认的订单，确认付款后入账 */
async function checkOrder(order: RechargeOrderRow, purpose: QueryPurpose, source: RechargeSource, tradeNo = ""): Promise<CheckOutcome> {
  const { payment, reason, refusal, reply, result } = await askPlatform(order, purpose, tradeNo);
  if (payment) {
    settlePayment(payment, source);
  }
  // 以订单现在的状态为准：查询期间可能已经由通知到账，或被作废
  const current = readOrder(getDb(), order.order_no);
  if (current?.voided_at) {
    return { result: "voided" };
  }
  if (current?.confirmed_at) {
    return { result: "paid" };
  }
  return payment ? mismatch : { result, reason, reply, refusal };
}

/** 给管理员看的说明，包括平台的原话。来自外部，界面只能当纯文本显示 */
const explain = ({ reason, reply }: CheckOutcome): string => [reason, reply && `平台答复：“${reply}”`].filter(Boolean).join("，");

// ---- 平台的通知和付款后跳回 ----

/** 签名有效的付款结果会带来什么：加积分、确认一笔已到账的订单，或提醒管理员去退款（付了两次、付了已作废的订单） */
interface Claim {
  effect: "credit" | "confirm" | "duplicate" | "voided";
  order: RechargeOrderRow;
}

/** 需要先由平台证实的结果；返回 null 时（例如已经到账并确认过的重复通知，或已经提醒过的第二笔付款）直接处理即可 */
function claimToVerify(notice: EpayNotice, source: "notify" | "return"): Claim | null {
  const verdict = judge(getDb(), notice, true);
  if (verdict.kind === "credit") {
    return { effect: "credit", order: verdict.order };
  }
  if (verdict.kind === "settled") {
    return verdict.confirms ? { effect: "confirm", order: verdict.order } : null;
  }
  const isOnRecord = (["duplicate_payment", "manual_trade_mismatch"] as const).some((reason) => hasEvent(getDb(), reason, notice.orderNo, notice.tradeNo));
  if (verdict.reason === "duplicate_payment" && isOnRecord) {
    return null;
  }
  // 作废的订单不会加积分，平台的通知直接记录；跳回地址可能是没有收到钱时签发的，不能凭它让管理员去退款
  const effect = verdict.reason === "duplicate_payment" ? "duplicate" : verdict.reason === "voided_payment" && source === "return" ? "voided" : null;
  return effect && verdict.order ? { effect, order: verdict.order } : null;
}

/** 平台说已付款，但说的不是这笔订单应付的那笔钱 */
function isWrongPayment(payment: EpayNotice): boolean {
  const verdict = judge(getDb(), payment, true);
  return verdict.kind === "report" && ["amount_mismatch", "merchant_mismatch", "merchant_changed"].includes(verdict.reason);
}

/** 一笔签名有效的付款，向平台核对的结论。detail 是平台的答复，给管理员看 */
type Proof =
  /** 平台确认收到了钱。exact 为 false 时说的是这笔订单的另一条记录；ignored 表示按交易号问，平台却直接返回了另一条 */
  | { state: "confirmed"; payment: EpayNotice; exact: boolean; ignored?: boolean }
  | { state: "denied"; detail: string }
  | { state: "unknown"; detail: string };

/** 平台明确说没有收到这笔钱：未付款、已退款、已冻结、预授权、属于别的订单，或金额不符 */
const isNegative = (answer: PlatformAnswer): boolean => answer.refusal !== undefined || answer.found === true;

/**
 * 先按交易号问；没有得到明确答复时，再按商户订单号问一次。按订单号查到的“未付款”“已退款”什么时候能当作否认：
 *
 * 2020 年的旧版彩虹每打开一次付款链接就新建一条记录，按订单号只返回最早的那条，它未付款不代表别的记录没有付款。
 * 但公开的各个版本（包括这个旧版）都支持按交易号查，而且精确返回那一条，真的付过款时第一次就能得到确认。因此：
 * - 平台说没有这个交易号，或答复了却没有确认（例如“订单未支付”）：按订单号的答复就是否认。
 * - 第一次根本没有问到（超时、HTTP 错误）：只有两次说的是同一条记录时才算，否则可能是旧版的另一条。
 * - 平台忽略交易号，直接返回了另一条记录：说明不支持按交易号查，这条记录的状态与所问的付款无关，不算否认，也不必再问。
 * 认不出的状态值（例如 status=5）和“商户密钥错误”既不是确认也不是否认，按没有答复处理：凭签名入账，标为“平台未确认”。
 */
async function provePayment(order: RechargeOrderRow, tradeNo: string, deadline: number): Promise<Proof> {
  const ask = (number: string): Promise<PlatformAnswer> => readPlatform(order, number, Math.max(1, deadline - Date.now()));
  const isSameRecord = (number = ""): boolean => number === "" || number.toLowerCase() === tradeNo.toLowerCase();
  const conclude = (answer: PlatformAnswer, isAboutThis: boolean, detail: string): Proof => {
    if (answer.payment) {
      // 平台没有说是哪笔交易时，以通知里的为准
      return isWrongPayment(answer.payment)
        ? { state: "denied", detail: "支付平台确认了付款，但金额或商户与订单不符" }
        : { state: "confirmed", payment: answer.payment, exact: isSameRecord(answer.payment.tradeNo) };
    }
    return { state: isAboutThis && isNegative(answer) ? "denied" : "unknown", detail };
  };

  const first = await ask(tradeNo);
  const isAnswered = first.payment || isNegative(first) || first.result === "abnormal" || first.cause === "other_record";
  if (isAnswered || tradeNo === "" || deadline - Date.now() < 200) {
    const proof = conclude(first, true, explain(first));
    return proof.state === "confirmed" ? { ...proof, ignored: tradeNo !== "" && !proof.exact } : proof;
  }
  const second = await ask("");
  const isAboutThis = first.cause !== "unreachable" || isSameRecord(second.tradeNo);
  const detail = first.reason === second.reason && first.reply === second.reply ? explain(first) : `按交易号查询：${explain(first)}；按商户订单号查询：${explain(second)}`;
  return conclude(second, isAboutThis, detail);
}

const proving = new Map<string, Promise<Proof | null>>();

/** 同一笔付款的通知同时到达时只问一次，共用结论。没有等到名额时返回 null */
function proveNotice(order: RechargeOrderRow, tradeNo: string): Promise<Proof | null> {
  const key = `${order.order_no} ${tradeNo}`;
  const lastMoment = Date.now() + noticeLimits.totalMs;
  const pending =
    proving.get(key) ??
    withQuerySlot(order, "notice", () => provePayment(order, tradeNo, Math.min(lastMoment, Date.now() + noticeLimits.queryMs))).finally(() => proving.delete(key));
  proving.set(key, pending);
  return pending;
}

/**
 * 处理签名有效的付款结果。通知和跳回地址里的参数、签名完全相同，平台在没有收到钱、已经退款时也可能签发跳回地址，
 * 用户可以把它改发到通知接口，因此签名有效也要先问平台。返回 true 时才能向平台回复 success。
 */
async function settleSigned(notice: EpayNotice, { effect, order }: Claim, source: "notify" | "return"): Promise<boolean> {
  const tradeNo = clip(notice.tradeNo);
  const proof =
    source === "notify" ? await proveNotice(order, tradeNo) : await withQuerySlot(order, "user", () => provePayment(order, tradeNo, Date.now() + returnQueryMs));
  // 名额用完不等于平台答不上来：回复 fail，平台稍后会重发
  if (!proof) {
    return false;
  }
  if (proof.state === "denied") {
    if (effect !== "voided") {
      recordDenial(notice, source, order.user_id, proof.detail);
    }
    return false;
  }
  const ignoresTradeNo = "支付平台不支持按交易号查询";
  // 说的是这笔订单的另一条记录时，能证明订单付过款，不能证明又付了一次
  if (proof.state === "confirmed" && (proof.exact || effect !== "duplicate")) {
    const settled = settlePayment(proof.exact ? notice : proof.payment, source);
    // 平台只确认了另一条，而通知说的这个交易号从来没有记下过：可能付了两次，也可能只是两种编号，与两笔通知按相反的顺序到达时一样提醒
    const isNew = ![order.trade_no, order.manual_trade_no].some((number) => number?.toLowerCase() === tradeNo.toLowerCase());
    if (settled && proof.ignored && isNew && source === "notify") {
      settlePayment(notice, source, ignoresTradeNo, true);
    }
    return settled;
  }
  if (source === "return") {
    return false;
  }
  // 平台没有明确答复时才只凭签名，并标为“平台未确认”。否认过的除外，否则反复重放、等平台出一次故障就能得逞
  const detail = proof.state === "unknown" ? proof.detail : ignoresTradeNo;
  return !wasDenied(order.order_no, tradeNo) && settlePayment(notice, source, detail, proof.state === "confirmed");
}

/** 平台查单时曾经明确否认过这笔交易，包括已标记处理的 */
const wasDenied = (orderNo: string, tradeNo: string): boolean => hasEvent(getDb(), "platform_denied", orderNo, tradeNo);

/** 平台的异步通知。返回 true 时才能向平台回复 success */
export async function handleNotice(params: URLSearchParams): Promise<boolean> {
  const notice = readVerifiedNotice(params, "notify");
  if (!notice) {
    return false;
  }
  const claim = claimToVerify(notice, "notify");
  if (!claim) {
    return settlePayment(notice, "notify", "没有向支付平台查询");
  }
  const { orderNo } = notice;
  const tradeNo = clip(notice.tradeNo);
  const denied = wasDenied(orderNo, tradeNo);
  const { gatewayUrl } = getRechargeSettings();
  // 不能查单的网关没有别的依据，只能凭签名，见设置页的提醒。关闭充值时可以清空网关地址，之前的付款仍然要到账
  if (!canQueryGateway(gatewayUrl)) {
    return !denied && settlePayment(notice, "notify", gatewayUrl ? "网关地址不是 https，不能向支付平台查单" : "支付设置里没有网关地址，不能向支付平台查单");
  }
  // 免得有人反复重放平台否认过的参数，或已经到账、只等平台确认的通知
  if ((denied || claim.effect === "confirm") && !takeRateLimit(`recharge-repeat:${orderNo}:${tradeNo}`, 1, noticeLimits.repeatMs)) {
    // 交易号已经记在订单上时没有新的内容，平台不必再发；还没有记下的，上一次可能没有处理成，要让平台重发
    return !denied && (claim.order.trade_no ?? "").toLowerCase() === tradeNo.toLowerCase();
  }
  return settleSigned(notice, claim, "notify");
}

/** 付款后浏览器跳回。只触发一次核对，平台确认付款才入账；网关不能查单时什么都不做，只等平台的通知 */
export async function handleReturn(params: URLSearchParams): Promise<void> {
  const notice = readVerifiedNotice(params, "return");
  if (!notice || !canQueryGateway(getRechargeSettings().gatewayUrl)) {
    return;
  }
  const claim = claimToVerify(notice, "return");
  if (claim) {
    await settleSigned(notice, claim, "return");
  } else {
    settlePayment(notice, "return", "没有向支付平台查询");
  }
}

// ---- 用户和管理员的核对 ----

const contactAdmin = "请把订单号发给管理员处理，不要再次付款";

const userMessages: Record<RechargeCheckResult, string | null> = {
  paid: null,
  unpaid: "支付平台还没有收到这笔付款。如果已经付过，请不要再次付款，稍等片刻再试；一直没有到账就把订单号发给管理员",
  throttled: "查询过于频繁，请稍后再试",
  unavailable: "暂时联系不上支付平台，请稍后再试。如果已经付过，请不要再次付款",
  mismatch: `支付平台确认了付款，但与订单不符，${contactAdmin}`,
  merchant_changed: `本站更换过收款账户，无法自动确认这笔订单。如果已经付过，${contactAdmin}`,
  too_old: `订单创建已超过 ${userCheckDays} 天。如果已经付过，${contactAdmin}`,
  abnormal: `支付平台显示这笔付款的状态异常，${contactAdmin}`,
  voided: "这笔订单已被管理员作废，请不要付款。如果已经付过，请联系管理员退款",
};

/** 给管理员的办法。已经到账的订单见 adviseAfterCheck，但名额用完时没有得到新的答复，只说稍后再试 */
function adviseAdmin(order: RechargeOrderRow, { refusal, result }: CheckOutcome): string {
  if (result === "throttled") {
    return "正在进行的核对过多，请稍后再试";
  }
  if (order.status === "paid") {
    return adviseAfterCheck(order, result, listTradeNumbers(getDb(), order.order_no));
  }
  if (result === "voided") {
    return "这笔订单已作废，没有向支付平台查询";
  }
  if (refusal) {
    return `没有入账，请到支付平台后台核对。${describeWayOut(order)}`;
  }
  const hints: Partial<Record<RechargeCheckResult, string>> = {
    unpaid: "平台可能有多条商户订单号相同的记录，请到平台后台逐条核对；其中有已付款的，用“线下核实入账”",
    unavailable: "不能确认是否付款，请稍后再试，或到支付平台后台核对",
    merchant_changed: `不能确认是否付款。请到${originalPlatform(order)}后台核对，确认收款后使用“线下核实入账”`,
    // 状态或金额认不出来，平台并没有拒绝：可以担保入账
    abnormal: "没有入账。请到支付平台后台核对，确认收款后使用“线下核实入账”",
  };
  return [hints[result], warnBeforeCredit(order)].filter(Boolean).join("。");
}

export async function checkOwnOrder(userId: string, orderNo: string): Promise<{ order: RechargeOrder; result: RechargeCheckResult; message: string | null }> {
  const order = readOwnOrder(userId, orderNo);
  const isTooOld = order.created_at < new Date(Date.now() - userCheckDays * 86_400_000).toISOString();
  const { result }: CheckOutcome =
    order.status === "paid" ? { result: "paid" } : order.voided_at ? { result: "voided" } : isTooOld ? { result: "too_old" } : await checkOrder(order, "user", "query");
  const current = getOwnOrder(userId, orderNo);
  // 查询期间可能已经由通知到账，而这次的答复还是旧的。平台有没有确认只告诉管理员
  const shown = current.status === "paid" ? "paid" : result;
  return { order: current, result: shown, message: userMessages[shown] };
}

function readAnyOrder(orderNo: string): RechargeOrderRow {
  const order = readOrder(getDb(), orderNo);
  if (!order) {
    throw new CodedError("订单不存在", 404, "order_not_found");
  }
  return order;
}

function adminOrder(orderNo: string): AdminRechargeOrder {
  const order = readAnyOrder(orderNo);
  const user = getUserById(order.user_id);
  return toAdminOrder({ ...order, user_name: user?.name, user_email: user?.email });
}

/**
 * 已经到账的订单也向平台核对一次：担保入账和只凭签名到账的，平台从来没有确认过；正常到账的可能后来在平台退了款。
 * 先按交易号问，没有明确答复再按商户订单号。平台确认之前没有确认过的订单时补上确认；其他情况只如实报告，不改动订单和余额。
 */
async function recheckPaidOrder(order: RechargeOrderRow): Promise<CheckOutcome> {
  let outcome: CheckOutcome = { result: "unavailable" };
  for (const tradeNo of new Set([order.trade_no ?? order.manual_trade_no ?? "", ""])) {
    if (order.confirmed_at) {
      // 平台给出的是另一个交易号也算已付款：这里只核对，不据此判断付了两次
      const answer = await askPlatform(order, "admin", tradeNo);
      const isWrong = answer.payment !== undefined && isWrongPayment(answer.payment);
      outcome = isWrong ? { result: "mismatch", reason: "支付平台确认了付款，但金额或商户与订单不符" } : answer;
      if (answer.payment && !isWrong) {
        // 之前对同一笔交易的否认已经过时，例如查单时平台还没有更新状态
        const confirmedNo = answer.payment.tradeNo || order.trade_no || "";
        atomic((database) => clearSettledEvents(database, order.order_no, confirmedNo));
      }
    } else {
      outcome = await checkOrder(order, "admin", "admin", tradeNo);
    }
    if (outcome.result === "paid" || outcome.result === "throttled" || outcome.refusal || order.merchant_id !== getRechargeSettings().merchantId) {
      break;
    }
  }
  return outcome;
}

export async function checkOrderAsAdmin(session: SessionActor, orderNo: string): Promise<{ order: AdminRechargeOrder; result: RechargeCheckResult; message: string | null }> {
  const order = readAnyOrder(orderNo);
  const outcome: CheckOutcome = !takeRateLimit(`recharge-check:${session.sessionHash}`, adminChecksPerMinute, 60_000)
    ? { result: "throttled" }
    : order.voided_at
      ? { result: "voided" }
      : order.status === "paid"
        ? await recheckPaidOrder(order)
        : await checkOrder(order, "admin", "admin");
  return { order: adminOrder(orderNo), result: outcome.result, message: [explain(outcome), adviseAdmin(readAnyOrder(orderNo), outcome)].filter(Boolean).join("。") || null };
}

// ---- 线下核实入账和作废 ----

const tooManyChecks = (): CodedError => new CodedError("正在进行的核对过多，请稍后再试", 429, "rate_limited");
const alreadyPaid = (): CodedError => new CodedError("这笔订单已经到账，没有重复入账", 409, "already_paid");

function assertCreditable(order: RechargeOrderRow): void {
  if (order.status === "paid") {
    throw alreadyPaid();
  }
  if (order.voided_at) {
    throw new CodedError("这笔订单已经作废，不能入账", 409, "order_voided");
  }
  if (!getUserById(order.user_id)) {
    throw new CodedError("下单的用户已被删除，无法入账，请在支付平台退款", 409, "user_missing");
  }
}

/**
 * 管理员在支付平台核实收款后入账。与自动到账共用 creditOrder，因此之后再收到通知也不会重复加积分；
 * 没有先作废就用“调整余额”补则没有这个保证。
 *
 * 1. 先核对管理员从平台抄来的商户订单号：同一笔付款有好几种交易号，只有它能说明付款属于哪笔订单。
 * 2. 再问平台，先按商户订单号、后按交易号。确认付款就按正常到账处理；明确不能入账的（已退款、属于别的订单等）拒绝。
 * 3. 平台没有确认时一律不入账，并把原因和平台的原话告诉管理员。管理员声明已在平台后台核实，并输入登录密码，才由他担保入账，
 *    同时记下原因、平台的原话和操作人。
 */
export async function confirmOrder(session: SessionActor, orderNo: string, input: ConfirmOrderInput): Promise<AdminRechargeOrder> {
  const order = readAnyOrder(orderNo);
  assertCreditable(order);
  if (input.merchantOrderNo !== orderNo) {
    throw new CodedError("这笔付款属于另一笔订单：平台记录上的商户订单号与这笔订单的订单号不同，没有入账", 409, "merchant_order_mismatch");
  }
  if (readOrder(getDb(), input.tradeNo)) {
    throw new CodedError("交易号填成了本站的订单号。请填写支付平台的系统订单号，没有入账", 409, "trade_no_is_order_no");
  }
  if (!takeRateLimit(`recharge-confirm:${session.sessionHash}`, adminChecksPerMinute, 60_000)) {
    throw tooManyChecks();
  }

  const outcomes: Array<[string, CheckOutcome]> = [];
  for (const [label, tradeNo] of [["按商户订单号查询", ""], ["按交易号查询", input.tradeNo]] as const) {
    const outcome = await checkOrder(order, "confirm", "admin", tradeNo);
    if (outcome.result === "paid") {
      return adminOrder(orderNo);
    }
    if (outcome.result === "throttled") {
      throw tooManyChecks();
    }
    outcomes.push([label, outcome]);
    if (outcome.result === "voided" || outcome.refusal === "platform_mismatch" || order.merchant_id !== getRechargeSettings().merchantId) {
      break; // 换一种方式再问也没有意义
    }
  }
  const current = readAnyOrder(orderNo);
  if (current.status === "paid" && current.paid_via !== "manual") {
    return adminOrder(orderNo); // 查询期间已经由通知到账
  }
  assertCreditable(current);
  // 按交易号的答复针对这一笔付款，比按商户订单号的更准确
  const refused = outcomes.map(([, outcome]) => outcome).reverse().find((outcome) => outcome.refusal);
  if (refused?.refusal) {
    const advice = ["platform_mismatch", "payment_refused"].includes(refused.refusal) ? `。${describeWayOut(current)}` : "";
    throw new CodedError(`没有入账：${explain(refused)}${advice}`, 409, refused.refusal);
  }

  // 等平台出故障时再来找管理员补单的人，之前可能被平台否认过：不拦，但一定要让管理员看到
  const denials = listDenials(getDb(), orderNo);
  const history = denials
    .slice(0, 3)
    .map(({ detail, last_seen_at, trade_no }) => `${describeTime(last_seen_at)}，交易号 ${trade_no || "（没有）"}：${detail}`)
    .join("；");
  const warning = history && `支付平台曾经否认过这笔订单的付款${denials.length > 1 ? `，共 ${denials.length} 条` : ""}：${history}`;
  const sameReason = new Set(outcomes.map(([, outcome]) => outcome.reason)).size === 1;
  const reason = sameReason ? outcomes[0][1].reason ?? "" : outcomes.map(([label, outcome]) => `${label}：${outcome.reason}`).join("；");
  const reply = [...new Set(outcomes.map(([, outcome]) => outcome.reply).filter(Boolean))].join("；");
  if (!input.verifiedOnPlatform) {
    const answer = explain({ result: "unavailable", reason, reply });
    const cautions = [
      outcomes.some(([, { result }]) => result === "merchant_changed") ? `请到${originalPlatform(current)}后台核实` : "", warning && `注意：${warning}`, warnBeforeCredit(current),
    ].filter(Boolean);
    throw new CodedError([`支付平台没有确认这笔付款，还没有入账。${answer}`, ...cautions].join("。"), 409, "cannot_verify");
  }
  await confirmPassword(session, input.currentPassword);
  atomic((database) => {
    const actor = assertActiveAdmin(session.id);
    const current = readAnyOrder(orderNo);
    assertCreditable(current);
    const used = findTradeNoUse(database, current, input.tradeNo);
    if (used) {
      throw new CodedError(`这个交易号已经用于订单 ${used.order_no}，一笔付款只能给一笔订单入账`, 409, "trade_no_used");
    }
    const manual = {
      tradeNo: input.tradeNo, note: clip(input.note, 200), reason: clip(warning ? `${reason}（${warning}）` : reason, 1000), platformReply: clip(reply, 300),
      actor: { id: actor.id, name: actor.name, email: actor.email },
    };
    if (!creditOrder(database, current, { tradeNo: "", source: "manual", manual })) {
      throw alreadyPaid();
    }
  });
  return adminOrder(orderNo);
}

/**
 * 作废一笔还没有到账的订单。在支付平台退款之前先做这一步：平台可能给已退款的订单重发“付款成功”的通知，
 * 不作废的话用户既拿回了钱又得到积分。作废后不能恢复。
 */
export function voidOrder(adminId: string, orderNo: string, reason: string): AdminRechargeOrder {
  atomic((database) => {
    const { email, id, name } = assertActiveAdmin(adminId);
    const order = readAnyOrder(orderNo);
    if (order.voided_at) {
      throw new CodedError("这笔订单已经作废", 409, "order_voided");
    }
    if (!markOrderVoided(database, { orderNo, reason: clip(reason, 200), actor: { id, name, email }, now: nowIso() })) {
      throw new CodedError(`这笔订单已经到账，不能作废。${adviseBeforeRefund(order)}`, 409, "already_paid");
    }
  });
  return adminOrder(orderNo);
}

/**
 * 记下管理员对一笔已到账订单的核实结论：钱确实收到了，或积分已经扣回。之后再核对时据此提示，免得重复扣；
 * “平台未确认”的待办里也不再列出。只作记录，不加减积分，也不会去掉“平台未确认”的标记。可以重复提交，以最后一次为准。
 */
export function reviewOrder(adminId: string, orderNo: string, input: ReviewOrderInput): AdminRechargeOrder {
  atomic((database) => {
    const { email, id, name } = assertActiveAdmin(adminId);
    readAnyOrder(orderNo);
    if (!markOrderReviewed(database, { orderNo, result: input.result, note: clip(input.note, 200), actor: { id, name, email }, now: nowIso() })) {
      throw new CodedError("这笔订单还没有到账，不需要标记", 409, "not_paid");
    }
  });
  return adminOrder(orderNo);
}
