import { isSettled, needsAdmin } from "./order-watch";
import type { WatchView } from "./order-watch";
import type { RechargeStatus } from "@/lib/recharge-types";

/** 颜色的含义见 app/palette.css */
export const statusLabels: Record<RechargeStatus, { label: string; tone: "warning" | "success" | "neutral" }> = {
  pending: { label: "待付款", tone: "warning" },
  paid: { label: "已到账", tone: "success" },
  expired: { label: "已过期", tone: "neutral" },
  voided: { label: "已作废", tone: "neutral" },
};

export const voidedText = "这笔订单已被管理员作废，请不要付款。如果已经付过，请联系管理员退款";

export interface ResultText {
  badge: { label: string; tone: "warning" | "success" | "neutral" | "processing" };
  title: string;
  text: string;
  /** 服务端对最近一次核对的说明，原样显示 */
  notice: string | null;
  /** 可以点“我已付款” */
  canCheck: boolean;
}

/** 结果页显示什么。以订单状态为先：核对的答复和到账可能差一步 */
export function describeResult({ order, outcome, phase }: WatchView, unit: string): ResultText | null {
  if (!order) {
    return null;
  }
  if (order.status === "paid") {
    return { badge: statusLabels.paid, title: "充值成功", text: `${order.credits} ${unit}已经到账，可以直接使用。`, notice: null, canCheck: false };
  }
  const message = outcome?.message ?? null;
  if (order.status === "voided") {
    // 之前核对时的说明（“还没有收到付款，稍后再试”）已经不适用
    return { badge: statusLabels.voided, title: "订单已作废", text: (outcome?.result === "voided" && message) || voidedText, notice: null, canCheck: false };
  }
  if (outcome && needsAdmin(outcome.result)) {
    return { badge: { label: "需要核实", tone: "warning" }, title: "需要管理员核实", text: message ?? "请把订单号发给管理员核实，不要再次付款", notice: null, canCheck: false };
  }
  if (order.status === "expired") {
    return { badge: statusLabels.expired, title: "已超过付款时间", text: "已超过付款时间。如果已经付款，请点“我已付款”核对", notice: message, canCheck: true };
  }
  return phase === "waiting"
    ? { badge: { label: "确认中", tone: "processing" }, title: "正在确认付款", text: "付款之后一般几秒就会到账，这里会自动更新，请不要重复付款。", notice: message, canCheck: true }
    : { badge: statusLabels.pending, title: "还没有确认到付款", text: "如果已经付款，请点“我已付款”核对，不要再次付款。", notice: message, canCheck: true };
}

/** 订单上方“有一笔订单等待确认”指向哪一笔：先看去付款前记下的，再看最近一笔。orders 是最近的订单，读取失败时为 null */
export function waitingOrder(saved: string | null, orders: Array<{ orderNo: string; status: RechargeStatus }> | null): { orderNo: string | null; clearSaved: boolean } {
  const known = orders?.find((order) => order.orderNo === saved);
  if (saved && !(known && isSettled(known))) {
    return { orderNo: saved, clearSaved: false };
  }
  const latest = orders?.[0];
  return { orderNo: latest?.status === "pending" ? latest.orderNo : null, clearSaved: saved !== null };
}
