// 给管理员看的处理办法：异常记录，以及核对一笔订单之后。
//
// 照着提示操作的人会真的退款、加减积分，而且处理完之后还会看到同一条记录，别的管理员也会看到。因此：
// - 先看事实（lib/recharge-standing.ts）再说话，写明加过多少、扣过多少、还差多少；做过的事不再叫人做一次。
// - 签名有效不等于收到了钱，平台的否认也不一定针对到账的那笔；退不退款本站不知道，只能写明条件。
// - 用户还留着积分时不能只说“退款”，否则他既拿回了钱又留着积分：先扣回，扣不回的只退对应的部分。
// - 合计不可信时（备注没有写订单号，或写了两个）不写数，只说清怎样才算对上：已付款、没有退款的每一笔对应一份积分。
// - 涉及两个交易号时说清是哪一笔，不要退到账的那笔。
// 界面直接显示这里的文字，不要自己根据 reason 判断。
import { creditsForFen, formatFen, parseGatewayAmount } from "./money";
import { isReclaimed, isReclaimUnseen, isRestoreUnseen, isUncertain, readOrphanStanding, readStanding } from "./recharge-standing";
import type { CreditStanding } from "./recharge-standing";
import type { RechargeEventRow, RechargeOrderRow } from "./recharge-store";
import type { RechargeCheckResult } from "./recharge-types";

const verifyFirst = "先到支付平台后台按订单号和交易号查，确认真的收到了钱、还没有退款";
const signatureOnly = "通知的签名有效，但没有向支付平台核对过，不代表收到了钱";
const searchLedger = (unit: string): string => `在${unit}流水里搜这个订单号`;
const finish = "处理完就把这条记录标记为已处理";
const nothingLeft = "把这条记录标记为已处理即可";

/** 服务器的时区不一定是中国，因此写明 */
export const describeTime = (iso: string): string => `${new Date(iso).toLocaleString("zh-CN", { timeZone: "Asia/Shanghai", hour12: false })}（北京时间）`;

/** 换过收款账户的订单要到那里去查：在现在的平台必然找不到，会把正常付的款当成没付 */
export const originalPlatform = (order: RechargeOrderRow): string => `原支付平台（商户号 ${order.merchant_id}，${order.gateway_url}）`;

const isSameNumber = (left: string | null, right: string | null): boolean => Boolean(left && right) && left?.toLowerCase() === right?.toLowerCase();

function distinctNumbers(numbers: Array<string | null | undefined>): string[] {
  return [...new Map(numbers.filter((number) => number).map((number) => [String(number).toLowerCase(), String(number)])).values()];
}

/** 记录里的交易号是不是到账的那一笔；还没有到账，或没有办法比较时为 null */
export function isCreditedTrade(event: Pick<RechargeEventRow, "trade_no">, order: RechargeOrderRow): boolean | null {
  if (order.status !== "paid" || !event.trade_no) {
    return null;
  }
  // 担保入账的是管理员填的那一笔。他填的可能是支付宝的编号，与平台的不同不能说明是两笔
  if (order.paid_via === "manual" && !order.confirmed_at) {
    return isSameNumber(order.manual_trade_no, event.trade_no) || null;
  }
  return order.trade_no ? isSameNumber(order.trade_no, event.trade_no) : null;
}

// ---- 事实 ----

const describeChanges = ({ added, deducted }: { added: number; deducted: number }): string =>
  [added > 0 ? `增加了 ${added}` : "", deducted > 0 ? `扣减了 ${deducted}` : ""].filter(Boolean).join("、");

/** 到账多少、加过多少、扣过多少、标记过什么 */
function describeStanding(order: RechargeOrderRow | null, standing: CreditStanding): string {
  const { granted, held, shared, unit } = standing;
  const state = !order ? "" : order.status === "paid" ? `这笔订单共 ${granted} ${unit}，已经到账` : order.voided_at ? "这笔订单已作废，没有到账" : "这笔订单没有到账";
  const total = held < 0 ? `合计多扣了 ${-held} ${unit}` : order?.status === "paid" ? `合计还留给用户 ${held} ${unit}` : `合计给了用户 ${held} ${unit}`;
  const conclusion = order?.review_result === "reclaimed" ? "标记为“已扣回”" : "标记为“已核实收款”";
  return [
    state,
    describeChanges(standing) && `${unit}流水里备注带这个订单号的调整${describeChanges(standing)}，${total}`,
    describeChanges(shared) && `另有备注同时写着别的订单号的调整${describeChanges(shared)}，分不清有多少属于这一笔`,
    order?.review_result ? `${order.reviewer_name}于 ${describeTime(order.reviewed_at ?? "")}${conclusion}${order.review_note ? `，备注：“${order.review_note}”` : ""}` : "",
  ].filter(Boolean).join("；");
}

// ---- 三种会动积分的办法 ----

/** todo 是还要做的；unclear 是合计不可信，要先弄清楚再决定；done 是已经做过，不能再做；none 是与这笔订单无关 */
interface Plan {
  state: "todo" | "unclear" | "done" | "none";
  text: string;
}
const todo = (text: string): Plan => ({ state: "todo", text });
const done = (text: string): Plan => ({ state: "done", text });

/** 没有收到钱、或已经退款时，把到账的积分扣回 */
function planReclaim(order: RechargeOrderRow, standing: CreditStanding): Plan {
  const { deducted, granted, hadExtra, held, shared, sinceReview, unit } = standing;
  const steps = `${unit}，备注写上订单号，再把这笔订单标记为“已扣回”`;
  const lookFirst = `先${searchLedger(unit)}，弄清楚这笔付款的${unit}现在还有没有留给用户：已经扣回的不要再扣，直接标记为“已扣回”；还留着的，才用“调整余额”扣回，最多 ${granted} ${steps}`;
  if (order.review_result === "reclaimed" && sinceReview.added === 0) {
    const rest = deducted > 0 && held > 0 && !hadExtra ? `。还有 ${held} ${unit}没有扣回，多半是当时余额不够，要继续收回时最多再扣这么多` : "";
    return done(`已经标记为“已扣回”，不要再扣${rest}`);
  }
  if (isReclaimUnseen(order, standing)) {
    return todo(`标记为“已扣回”之后又增加过 ${sinceReview.added} ${unit}，可能已经补回。${lookFirst}`);
  }
  // 看不到补回，或补回时备注写了两个订单号：合计是 0 也不能说已经扣完
  if (isRestoreUnseen(order, standing) || shared.added > 0) {
    return todo(lookFirst);
  }
  if (held <= 0) {
    const excess = held < 0 ? `，还多扣了 ${-held} ${unit}，请核对是不是重复扣了` : "";
    return done(`${unit}已经全部扣回，不要再扣${excess}。请把这笔订单标记为“已扣回”`);
  }
  if (hadExtra || shared.deducted > 0) {
    return todo(lookFirst);
  }
  const rest = held < granted ? `之前只扣回了一部分，还差 ${held} ${unit}：` : "";
  return todo(`${rest}用“调整余额”扣回 ${held} ${steps}。之前扣过、只是备注没有写订单号的，不要再扣，直接标记为“已扣回”`);
}

/** 积分扣回之后，发现钱确实收到了、没有退：把实际扣掉的补回 */
function planRestore(order: RechargeOrderRow, standing: CreditStanding): Plan {
  const { deducted, granted, hadExtra, held, sinceReview, unit } = standing;
  const remark = "把这笔订单的标记改为“已核实收款”";
  if (!isReclaimed(order, standing)) {
    if (order.review_result === "reclaimed") {
      return isReclaimUnseen(order, standing)
        ? done(`标记为“已扣回”之后已经增加过 ${sinceReview.added} ${unit}，多半就是补回的，不要再补。确认之后${remark}`)
        : done(`${unit}已经补回，不要再补，只${remark}`);
    }
    return order.review_result === "received" ? done("已经标记为“已核实收款”，不要再补") : { state: "none", text: `${unit}没有扣回，不用补` };
  }
  if (hadExtra && held >= granted && !isUncertain(order, standing)) {
    // 另一笔付款也补过积分，扣掉的是已经退款的那一笔：留下的正好对应还没有退的
    const missing = 2 * granted - held;
    const both = missing > 0 ? `。只有支付平台后台有两笔已付款、都没有退款时，才还差 ${missing} ${unit}：补上，或者退掉其中一笔，只能做一样` : "";
    return done(`合计还留给用户 ${held} ${unit}，够一笔付款的。另一笔已经补成${unit}的，不要再补，也不要再退款${both}`);
  }
  if (isUncertain(order, standing) || hadExtra || held >= granted) {
    return {
      state: "unclear",
      text:
        `补回${unit}：先${searchLedger(unit)}，也看备注没有写订单号的调整，弄清楚现在实际留给用户多少（到账的 ${granted}，加上补的，减去扣的）；再到支付平台后台按商户订单号，数已付款、没有退款的有几笔，每笔对应 ${granted} ${unit}。` +
        `相符就不要再动${unit}，也不要再退款；不相符才用“调整余额”补上或扣回差额，备注写上订单号。最后把标记改对：钱还在的是“已核实收款”，都已经退款的是“已扣回”`,
    };
  }
  return todo(`用“调整余额”补回 ${granted - held} ${unit}（实际扣掉的数${deducted < granted ? `，不是订单的${unit}数` : ""}），备注写上订单号，再${remark}。扣掉的本来就是已经退款的那部分，或者已经补回过、只是备注没有写订单号的，不要再补，直接改标记`);
}

interface Refund {
  /** 要退款时怎么做 */
  step: string;
  /** 已经退过款的，怎样才算处理完 */
  settled: string;
}

/** 在支付平台退款。用户还留着积分时直接退全款，他就既拿回了钱又留着积分。paidFen 是实际收到的钱，不知道时为 null */
function describeRefund(order: RechargeOrderRow, standing: CreditStanding, paidFen: number | null = order.amount_fen): Refund {
  const { hadExtra, held, unit } = standing;
  // 不知道扣回了多少，或留下的是给另一笔付款的：不能写数，也不能叫人把留下的扣掉
  if (isUncertain(order, standing) || hadExtra) {
    return { step: "在支付平台退款，只退已经扣回的那部分对应的钱", settled: "已经退款的" };
  }
  if (held <= 0) {
    return { step: "在支付平台退款", settled: "已经退款的" };
  }
  const refundable = paidFen === null ? null : paidFen - Math.ceil((held * 100) / order.credits_per_yuan);
  const part = refundable === null ? "" : `（${formatFen(Math.max(0, refundable))} 元）`;
  const isNothing = refundable !== null && refundable <= 0;
  return {
    step: `在支付平台退款，退款前先把还留给用户的 ${held} ${unit}扣回，备注写上订单号；扣不回的，${isNothing ? "就不要退款" : `只退已扣回部分对应的钱${part}`}`,
    settled: `已经退款、而且还留给用户的 ${held} ${unit}也已经扣回的${isNothing ? "" : `，或者只退了已扣回部分对应的钱${part}的`}`,
  };
}

/** 没有到账、也不能入账，而钱确实收到了：退款，或者补积分，只能做一样 */
function planPayout(order: RechargeOrderRow | null, standing: CreditStanding, { credits, platform = "支付平台" }: { credits?: number; platform?: string } = {}): Plan {
  const { unit } = standing;
  const isOpen = order !== null && !order.voided_at;
  if (standing.held > 0) {
    return done(`已经补过${unit}，不要再补，也不要再退款${isOpen ? "。请先“作废”这笔订单，免得之后收到通知又加一次" : ""}`);
  }
  if (describeChanges(standing) || describeChanges(standing.shared)) {
    return todo(`先${searchLedger(unit)}，弄清楚这几条调整是不是为这笔付款做的：已经补过${unit}的不要再退款，已经退过款的不要再补${isOpen ? "。订单还没有作废的，先“作废”" : ""}`);
  }
  const amount = credits ? ` ${credits} ` : "";
  return todo(`${isOpen ? "先“作废”这笔订单，再" : ""}二选一，只能做一样：在${platform}退款，或者用“调整余额”补${amount}${unit}，备注写上订单号。已经退过款，或补过${unit}、只是备注没有写订单号的，不要再做一次`);
}

// ---- 核对一笔订单之后 ----

/** 平台明确拒绝入账、但管理员确认钱已经收到时的出路。先作废，之后再收到通知也不会重复加积分 */
export function describeWayOut(order: RechargeOrderRow): string {
  const standing = readStanding(order);
  return describeChanges(standing) || describeChanges(standing.shared)
    ? `${describeStanding(order, standing)}。${planPayout(order, standing).text}`
    : `如果确认钱已经收到、决定给${standing.unit}：先“作废”这笔订单，再用“调整余额”补，备注写上订单号；不给${standing.unit}就先作废，再到支付平台退款`;
}

/** 没有先作废就用“调整余额”补过的订单，再线下核实入账就给了两份。没有补过时为空 */
export function warnBeforeCredit(order: RechargeOrderRow): string {
  const standing = readStanding(order);
  return standing.held > 0 || standing.shared.added > 0
    ? `注意：${describeStanding(order, standing)}。已经为这笔付款补过${standing.unit}的，不要再入账，请“作废”这笔订单，免得之后收到通知又加一次`
    : "";
}

/** 已经到账的订单要退款时，先把积分扣回 */
export function adviseBeforeRefund(order: RechargeOrderRow): string {
  const standing = readStanding(order);
  const { state, text } = planReclaim(order, standing);
  const facts = describeStanding(order, standing);
  return state === "done"
    ? `${facts}。${text}。钱还没有退的，${describeRefund(order, standing).step}`
    : `需要退款时，先扣回${standing.unit}，最后到支付平台退款；扣不回的，只退已扣回部分对应的钱。${facts}。${text}`;
}

/** 这笔订单还出现过别的交易号：核对时只问到账的那一笔，它退了款，不代表用户没有付另一笔 */
function describeOtherTrades(others: string[], order: RechargeOrderRow, standing: CreditStanding): string {
  const { granted, hadExtra, held, unit } = standing;
  const lead = `这笔订单还出现过别的交易号（${others.join("、")}），也要核对`;
  if (isUncertain(order, standing)) {
    return `${lead}：已付款、没有退款的每一笔对应 ${granted} ${unit}，与实际留给用户的相符就不要再动${unit}，也不要再退款`;
  }
  if (held > granted) {
    return `${lead}：两笔都已付款、没有退款的，不要扣${unit}；只有一笔时，把多出来的 ${held - granted} ${unit}扣回，备注写上订单号`;
  }
  if (held === granted && hadExtra) {
    return `${lead}。合计还留给用户 ${held} ${unit}：另一笔已付款、没有退款，而且已经补成${unit}的，不要再补，也不要再退款`;
  }
  if (held === granted) {
    return `${lead}：只要有一笔已付款、没有退款，用户就付过钱，不要扣${unit}`;
  }
  return `${lead}：只要有一笔已付款、没有退款，就不要再扣${unit}，用户付了钱而没有得到全部${unit}。二选一，只能做一样：补回扣掉的 ${granted - held} ${unit}，备注写上订单号，再把标记改为“已核实收款”；或者${describeRefund(order, standing).step}`;
}

/**
 * 核对一笔已经到账的订单之后怎么办。平台确认已付款，而且积分没有处于扣回状态时，不需要做什么，返回空。
 * otherTrades 是这笔订单出现过的交易号，见 describeOtherTrades。
 */
export function adviseAfterCheck(order: RechargeOrderRow, result: RechargeCheckResult, otherTrades: string[] = []): string {
  const standing = readStanding(order);
  const facts = describeStanding(order, standing);
  if (result === "paid") {
    const { state, text } = planRestore(order, standing);
    return state === "todo" || state === "unclear" || order.review_result === "reclaimed"
      ? `支付平台确认收到了这笔钱。${facts}。${state === "todo" ? "确认没有退过款（包括部分退款）之后，" : ""}${text}。异常通知里对应的记录也标记为已处理`
      : "";
  }
  if (order.confirmed_at && result === "merchant_changed") {
    return `这笔订单已经到账，并且由当时的支付平台确认过。换过收款账户之后不能再核对，需要时请到${originalPlatform(order)}后台查看`;
  }
  if (order.confirmed_at && !["unpaid", "abnormal", "mismatch"].includes(result)) {
    return "这笔订单已经到账，这次没有得到支付平台的确认";
  }
  const { state, text } = planReclaim(order, standing);
  const doubt = order.confirmed_at
    ? ""
    : `${order.paid_via === "manual" ? "这笔由管理员担保入账" : "这笔订单到账时只凭通知的签名"}，至今没有得到支付平台的确认`;
  const others = distinctNumbers(otherTrades).filter((number) => !isSameNumber(number, order.trade_no ?? order.manual_trade_no));
  const otherPayment = others.length > 0 ? describeOtherTrades(others, order, standing) : "";
  const where =
    result === "merchant_changed"
      ? `请到${originalPlatform(order)}后台核对这笔订单的每一条记录，在现在的平台查不到不等于没有收款`
      : "请到支付平台后台核对这笔订单的每一条记录";
  const unpaid = others.length > 0 ? "每一笔都没有收到钱、或者都已经退款时，" : "确实没有收到钱或已经退款时，";
  // 别的付款也补过积分：都退款了就要全部扣回，不止这一笔的
  const isAll = others.length > 0 && standing.hadExtra && standing.held > 0 && !isUncertain(order, standing);
  const reclaim = isAll ? `把留给用户的 ${standing.held} ${standing.unit}全部扣回，备注写上订单号，再把这笔订单标记为“已扣回”` : text;
  const condition = result === "mismatch" ? `金额不同的，只按实际收到的钱调整差额；${unpaid}` : unpaid;
  return [doubt, facts, state === "done" ? "" : where, otherPayment, state === "done" ? `${text}${isAll ? `。${unpaid}才${reclaim}` : ""}` : `${condition}${reclaim}`].filter(Boolean).join("。");
}

// ---- 异常记录 ----

/** 平台否认了一笔签名有效的付款。否认的可能是同一笔订单的另一笔交易，到账的那笔完全正常 */
function adviseOnDenial(event: RechargeEventRow, order: RechargeOrderRow | null, standing: CreditStanding): string {
  if (order?.status !== "paid") {
    const payout = planPayout(order, standing, { credits: order?.credits });
    if (payout.state === "done") {
      return `这次没有加${standing.unit}。${describeStanding(order, standing)}。${payout.text}，然后${nothingLeft}`;
    }
    const again = order && !order.voided_at ? "先对这笔订单点“重新核对”；仍然不能到账的，" : "";
    return `这次没有加${standing.unit}。请到支付平台后台看这笔交易的实际状态：没有收到钱或已经退款的，${nothingLeft}。平台显示已付款、还没有退款的，${again}${payout.text}。${finish}`;
  }
  const isCredited = isCreditedTrade(event, order);
  if (order.confirmed_at && !isCredited) {
    return `到账的那笔${order.trade_no ? `（交易号 ${order.trade_no}）` : ""}已经由支付平台确认，不受影响，不要扣${standing.unit}。被否认的是同一笔订单的另一次付款，多半没有付成或已经退掉，${nothingLeft}`;
  }
  const { state, text } = planReclaim(order, standing);
  if (state === "done") {
    return `${describeStanding(order, standing)}。${text}。然后${nothingLeft}`;
  }
  const which = isCredited
    ? "被否认的就是到账的那笔交易"
    : isCredited === false
      ? `被否认的是同一笔订单的另一笔交易，但到账的那笔（交易号 ${order.trade_no}）也还没有得到支付平台的确认`
      : "不能确定被否认的是不是到账的那笔交易";
  return `${which}，先不要扣${standing.unit}。请对这笔订单点“重新核对”：显示平台已确认付款就把这条记录标记为已处理，否则按那里的提示到支付平台后台核实，处理完再标记`;
}

/** 金额不符的订单之前已经担保入账：不能作废，只调整差额，使留给用户的积分等于实际收到的钱 */
function adviseOnPaidMismatch(event: RechargeEventRow, order: RechargeOrderRow, standing: CreditStanding): string {
  const fen = parseGatewayAmount(event.amount);
  const target = fen === null ? null : creditsForFen(fen, order.credits_per_yuan);
  const { hadExtra, held, sinceReview, unit } = standing;
  const head = `这笔订单之前已经到账，不能作废。订单是 ${formatFen(order.amount_fen)} 元，付款记录里是 ${event.amount || "（没有金额）"} 元${target === null ? "" : `，相当于 ${target} ${unit}`}。${describeStanding(order, standing)}`;
  if (held === target && !isUncertain(order, standing)) {
    return `${head}，与实际收到的相符，不要再调整，${nothingLeft}`;
  }
  if (order.review_result === "reclaimed" && sinceReview.added === 0) {
    return `${head}。${unit}已经扣回，不要再调整。钱还没有退的，${describeRefund(order, standing, fen).step}，然后${nothingLeft}`;
  }
  // 备注没有写订单号时只能靠标记。记录出现之前的标记说的不是这件事
  if (order.review_result === "received" && sinceReview.added === 0 && sinceReview.deducted === 0 && (order.reviewed_at ?? "") >= event.first_seen_at) {
    return `${head}。这条记录出现之后已经标记为“已核实收款”，不要再调整，${nothingLeft}`;
  }
  const verify = "请到支付平台后台核对实际收到的金额";
  const remark = "再把这笔订单标记为“已核实收款”";
  if (target === null || hadExtra || isUncertain(order, standing)) {
    return `${head}。${verify}，再${searchLedger(unit)}，弄清楚现在实际留给用户多少：与收到的钱相符就不要再调整，不符才用“调整余额”补上或扣回差额，备注写上订单号；${remark}。${finish}`;
  }
  const step = target > held ? `补上 ${target - held}` : `扣回 ${held - target}`;
  return `${head}。${verify}，确实是这个数，就用“调整余额”${step} ${unit}，备注写上订单号，使合计等于 ${target}，${remark}。已经调整过、只是备注没有写订单号的，不要再调整，直接标记为“已核实收款”。${finish}`;
}

/** 同一笔订单出现了两个交易号：可能付了两次，也可能是同一笔付款的两种编号 */
function adviseOnTwoTrades(event: RechargeEventRow, order: RechargeOrderRow, standing: CreditStanding): string {
  // 订单现在的交易号可能已经变成这一条记录的，因此另一个编号用记录产生时的
  const numbers = distinctNumbers([event.other_trade_no ?? order.trade_no, event.trade_no, order.trade_no]);
  const kept = order.trade_no ?? event.other_trade_no ?? "";
  const lead = `${event.reason === "duplicate_payment" ? `已经到账的订单又收到一个不同的交易号，没有重复加${standing.unit}` : "同一笔订单有不同的交易号"}（${numbers.join(" 和 ")}）`;
  const { state, text } = planRestore(order, standing);
  if (state === "unclear") {
    return `${lead}。${describeStanding(order, standing)}。${text}。${finish}`;
  }
  if (state === "todo") {
    const { settled, step } = describeRefund(order, standing);
    return `${lead}。${describeStanding(order, standing)}。这几个交易号里只要还有一笔已付款、没有退款，用户就付了钱而没有得到全部${standing.unit}。请到支付平台后台逐条核对：都没有收到钱的，或者都${settled}，${nothingLeft}；还有一笔没有退的，二选一，只能做一样：把它${step}；或者${text}。两笔都没有退的，先退掉其中一笔。${finish}`;
  }
  if (numbers.length < 2) {
    return `交易号 ${kept} 就是到账的那一笔，不要退它。需要核对的见这笔订单的其他记录，${nothingLeft}`;
  }
  const extra =
    standing.held > standing.granted || standing.shared.added > 0 || (standing.hadExtra && standing.held === standing.granted)
      ? `${describeStanding(order, standing)}。另一笔已经补成${standing.unit}的，不要再补，也不要再退款，${nothingLeft}。否则`
      : describeChanges(standing)
        ? `${describeStanding(order, standing)}。`
        : "";
  const unpaid = order.confirmed_at ? "" : "；一条都没有收到钱时，对这笔订单点“重新核对”，按那里的提示处理";
  return `${lead}。可能付了两次，也可能是同一笔付款的两种编号，不要直接退款。${extra}请到支付平台后台按商户订单号查，看有几条已付款、没有退款的记录：只有一条就不用退款；有两条才退掉多付的一笔，也就是交易号不是 ${kept} 的那一条，不要退到账的 ${kept}${unpaid}。已经退掉多付的一笔，或核对过不用退的，${nothingLeft}`;
}

function adviseOnReusedNumber(event: RechargeEventRow, order: RechargeOrderRow, standing: CreditStanding): string {
  if (order.confirmed_at) {
    const own = order.trade_no && !isSameNumber(order.trade_no, event.trade_no) ? `（交易号 ${order.trade_no}）` : "";
    return `这笔订单入账时用的交易号 ${event.trade_no} 也属于订单 ${event.related_order_no}，但它自己的付款${own}已经由支付平台确认，不要扣${standing.unit}，${nothingLeft}`;
  }
  const { state, text } = planReclaim(order, standing);
  const facts = describeStanding(order, standing);
  return state === "done"
    ? `${facts}。${text}。然后${nothingLeft}`
    : `这笔订单使用的交易号 ${event.trade_no} 也属于订单 ${event.related_order_no}，很可能是拿别人的交易号骗到了线下核实，也可能是当时抄错了编号。${facts}。请到支付平台后台按这笔订单的订单号查：它自己有已付款、没有退款的记录，就不要扣${standing.unit}；确实没有，${text}。${finish}`;
}

function adviseOnReclaimedPayment(event: RechargeEventRow, order: RechargeOrderRow, standing: CreditStanding): string {
  const { state, text } = planRestore(order, standing);
  const lead = `这笔订单的${standing.unit}扣回之后，支付平台又确认收到了钱${event.trade_no ? `（交易号 ${event.trade_no}）` : ""}。${describeStanding(order, standing)}`;
  const { settled, step } = describeRefund(order, standing);
  return state === "todo"
    ? `${lead}。请到支付平台后台核对，${settled}，${nothingLeft}；钱还在的，二选一，只能做一样：${step}；或者${text}。${finish}`
    : `${lead}。${text}。然后${nothingLeft}`;
}

function adviseOnPreviousAccount(event: RechargeEventRow, order: RechargeOrderRow | null, standing: CreditStanding): string {
  const platform = order ? originalPlatform(order) : `原支付平台（商户号 ${event.merchant_id}）`;
  if (order?.status === "paid") {
    return `通知来自更换前的收款账户，这笔订单已经到账。请到${platform}后台按商户订单号查，有两条已付款、没有退款的记录才退掉多付的一笔，否则${nothingLeft}`;
  }
  if (order && !order.voided_at) {
    const warning = warnBeforeCredit(order);
    return `这笔订单属于更换前的收款账户，可能真的付过钱。请到${platform}后台核对，确认收款后用“线下核实入账”；没有收到钱就标记为已处理${warning && `。${warning}`}`;
  }
  const payout = planPayout(order, standing, { credits: order?.credits, platform });
  return `通知来自更换前的收款账户，${order ? `这笔订单已作废，没有加${standing.unit}` : "本站已经没有这笔订单"}。${describeChanges(standing) ? `${describeStanding(order, standing)}。` : ""}${
    payout.state === "done" ? `${payout.text}，${nothingLeft}` : `请到${platform}后台核对，没有收到钱的，${nothingLeft}。确实收到了、还没有退款的，${payout.text}。${finish}`
  }`;
}

/** 没有到账、也不能线下核实入账的付款 */
function adviseOnStrayPayment(lead: string, order: RechargeOrderRow | null, standing: CreditStanding, credits?: number): string {
  const facts = describeChanges(standing) || describeChanges(standing.shared) ? `。${describeStanding(order, standing)}` : "";
  const { state, text } = planPayout(order, standing, { credits });
  return state === "done" ? `${lead}${facts}。${text}，然后${nothingLeft}` : `${lead}${facts}。${verifyFirst}；没有收到钱的，${nothingLeft}。确实收到了的，${text}。${finish}`;
}

/** 需要处理的记录该怎么处理。order 是它所说的订单，本站没有时为 null */
export function adviseOnEvent(event: RechargeEventRow, order: RechargeOrderRow | null): string {
  const standing = order ? readStanding(order) : readOrphanStanding(event.order_no);
  switch (event.reason) {
    case "platform_denied":
      return adviseOnDenial(event, order, standing);
    case "amount_mismatch": {
      if (order?.status === "paid") {
        return adviseOnPaidMismatch(event, order, standing);
      }
      const fen = parseGatewayAmount(event.amount);
      const credits = order && fen !== null ? creditsForFen(fen, order.credits_per_yuan) : undefined;
      const paid = credits === undefined ? "" : `：订单是 ${formatFen(order?.amount_fen ?? 0)} 元，付款记录里是 ${event.amount} 元，相当于 ${credits} ${standing.unit}`;
      return adviseOnStrayPayment(`付款金额与订单不符，没有入账，也不能线下核实${paid}`, order, standing, credits);
    }
    case "duplicate_payment":
    case "manual_trade_mismatch":
      return order ? adviseOnTwoTrades(event, order, standing) : `本站没有这笔订单，${nothingLeft}`;
    case "trade_no_reused":
      return order ? adviseOnReusedNumber(event, order, standing) : `本站没有这笔订单，${nothingLeft}`;
    case "reclaimed_payment":
      return order ? adviseOnReclaimedPayment(event, order, standing) : `本站没有这笔订单，${nothingLeft}`;
    case "voided_payment":
      return adviseOnStrayPayment(`这笔订单已作废，这次的付款没有加${standing.unit}`, order, standing, order?.credits);
    case "user_missing":
      return `下单的用户已被删除，无法入账。${signatureOnly}。${verifyFirst}，再在支付平台退款。没有收到钱或已经退过款的，${nothingLeft}`;
    case "order_not_found":
      return adviseOnStrayPayment(`本站没有这笔订单，可能超过保留时间已被清理。${signatureOnly}`, null, standing);
    case "merchant_mismatch":
      return `商户号与订单或现在的设置不符，没有入账。${verifyFirst}，并看清它属于哪个商户，再决定要不要在那里退款。没有收到钱或已经退过款的，${nothingLeft}`;
    case "merchant_changed":
      return adviseOnPreviousAccount(event, order, standing);
    default:
      // order_bad_signature
      return "可能是商户密钥填错，也可能是有人伪造，不能据此认定付过款。先检查商户密钥，再对这笔订单点“重新核对”，然后把这条记录标记为已处理";
  }
}
