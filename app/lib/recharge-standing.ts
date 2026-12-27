// 一笔充值订单的积分现在处于什么状态：到账给了多少，之后管理员加过、扣过多少，标记过什么结论。
//
// 给管理员的建议（lib/recharge-advice.ts）只依据这里的事实。人工调整没有关联订单，只能靠备注里的订单号认出来，
// 因此要求管理员在备注写上订单号；没有写的看不出来，这时以管理员的标记为准。
import { listAdjustments } from "./credit-ledger";
import { getCreditSettings, getDb } from "./db";
import type { RechargeOrderRow } from "./recharge-store";

interface Adjustments {
  added: number;
  deducted: number;
}

export interface CreditStanding extends Adjustments {
  /** 到账时给的积分，没有到账时为 0 */
  granted: number;
  /** 合计留给用户的：到账的，加上 added，减去 deducted。负数表示多扣了 */
  held: number;
  /**
   * 合计曾经超过到账时给的，例如给另一笔付款也补过积分。之后的扣减不知道是针对哪一笔的，只看合计会弄错。
   * 先扣后加（扣错了又补回）不算。
   */
  hadExtra: boolean;
  /** 备注里还写着别的订单号的调整：不知道各占多少，因此不计入上面的数，单独列出 */
  shared: Adjustments;
  /** 标记核实结论之后又加过、扣过多少，没有标记时为 0。包括备注写了几个订单号的：标记之后动过，标记就可能已经过时 */
  sinceReview: Adjustments;
  /** 站点设置里的积分单位，写建议时用 */
  unit: string;
}

/** 本站的订单号都是 32 位数字。同一个商户号可能还给别的系统用，它们的订单号可能很短甚至为空，按“备注里包含”去找会认错 */
const ownOrderNo = /^\d{32}$/;

const isOtherOrder = (note: string, orderNo: string): boolean => (note.match(/(?<!\d)\d{32}(?!\d)/g) ?? []).some((number) => number !== orderNo);

/** userId 为空时查所有用户：订单已经不在本站，不知道是谁的 */
function readAdjustments(orderNo: string, granted: number, userId: string | null, reviewedAt: string | null): CreditStanding {
  const standing: CreditStanding = {
    granted, held: granted, added: 0, deducted: 0, hadExtra: false, shared: { added: 0, deducted: 0 }, sinceReview: { added: 0, deducted: 0 },
    unit: getCreditSettings().creditUnit,
  };
  const count = (total: Adjustments, delta: number): void => {
    total[delta > 0 ? "added" : "deducted"] += Math.abs(delta);
  };
  for (const { balance_delta: delta, created_at: at, note } of ownOrderNo.test(orderNo) ? listAdjustments(getDb(), orderNo, userId) : []) {
    // 总是先调整积分、再标记，因此同一时刻的扣减算在标记之前；标记“已扣回”之后的增加则宁可算作已经补回
    if (reviewedAt && (delta > 0 ? at >= reviewedAt : at > reviewedAt)) {
      count(standing.sinceReview, delta);
    }
    if (isOtherOrder(note, orderNo)) {
      count(standing.shared, delta);
      continue;
    }
    count(standing, delta);
    standing.held += delta;
    standing.hadExtra ||= standing.held > granted;
  }
  return standing;
}

export const readStanding = (order: RechargeOrderRow): CreditStanding =>
  readAdjustments(order.order_no, order.status === "paid" ? order.credits : 0, order.user_id, order.reviewed_at);

/** 本站已经没有的订单 */
export const readOrphanStanding = (orderNo: string): CreditStanding => readAdjustments(orderNo, 0, null, null);

/**
 * 标记了“已扣回”，而积分流水里看不到只针对这笔订单的扣减（备注没有写订单号，或与别的订单写在一起）：
 * 扣了多少不知道，合计不可信。
 */
export const isReclaimUnseen = (order: RechargeOrderRow, { deducted }: CreditStanding): boolean => order.review_result === "reclaimed" && deducted === 0;

/** 反过来：扣减之后标记了“已核实收款”，却看不到补回。很可能补过，只是备注没有写订单号，合计同样不可信 */
export const isRestoreUnseen = (order: RechargeOrderRow, { granted, held, sinceReview }: CreditStanding): boolean =>
  order.review_result === "received" && sinceReview.deducted === 0 && held < granted;

/** 合计不可信：有的调整看不到，或分不清属于哪一笔。这时建议里不能写数 */
export const isUncertain = (order: RechargeOrderRow, standing: CreditStanding): boolean =>
  standing.shared.added > 0 || standing.shared.deducted > 0 || isReclaimUnseen(order, standing) || isRestoreUnseen(order, standing);

/** 已到账订单的积分是否处于扣回（包括只扣回一部分）、还没有补回的状态 */
export function isReclaimed(order: RechargeOrderRow, standing = readStanding(order)): boolean {
  // 标记是管理员最后的结论：之后没有再动过积分，就以标记为准
  if (order.review_result === "received" && standing.sinceReview.deducted === 0) {
    return false;
  }
  if (order.review_result === "reclaimed" && standing.sinceReview.added === 0) {
    return true;
  }
  if (isReclaimUnseen(order, standing)) {
    return false; // 标记之后又增加过，多半是补回的
  }
  return standing.held < standing.granted || standing.shared.deducted > 0;
}
