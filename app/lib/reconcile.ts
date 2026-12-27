// 逐个任务核对：实收积分是否等于 上游成本 × 汇率 × 加价。纯函数，后台统计和 scripts/reconcile-usage.ts 共用。
import { creditsForCost } from "./pricing";

/** task_finance 的一行，加上任务仍存在时的尺寸和画质 */
export interface TaskAuditRow {
  task_id: string;
  created_at: string;
  status: string;
  model_name: string | null;
  channel_id: string | null;
  channel_name: string | null;
  /** 公布模型价格的渠道；其他渠道返回的成本不可信，不会记录 */
  gateway_channel_id: string | null;
  images: number;
  reference_count: number;
  text_tokens_in: number | null;
  image_tokens_in: number | null;
  image_tokens_out: number | null;
  upstream_cost_usd: number | null;
  /** 创建任务时的 汇率 × 加价 × 100；不是按量计费时为 null */
  credits_per_usd: number | null;
  credits_quoted: number | null;
  credits_charged: number;
  requested_size: string | null;
  quality: string | null;
  quantity: number | null;
}

/**
 * matched: 实收等于应收；capped: 实际成本超过预计，按预计收取；unknown_cost: 上游没有返回成本，按预计收取；
 * relay: 由中转渠道完成，它的成本不可信，按预计收取；
 * refunded: 失败或停止，已全额退回；fixed_price: 统一价或定价表，与成本无关；running: 还没有完成；
 * mismatch: 以上都不能解释，需要排查
 */
export type AuditResult = "matched" | "capped" | "unknown_cost" | "relay" | "refunded" | "fixed_price" | "running" | "mismatch";

export interface TaskAudit {
  /** 按成本应收的积分；不适用时为 null */
  expected: number | null;
  /** 实收 − 应收 */
  difference: number | null;
  /** 因为不超过预计费用而少收的积分 */
  shortfall: number;
  result: AuditResult;
}

export function auditTask(row: TaskAuditRow): TaskAudit {
  const { credits_charged: charged, credits_per_usd: rate, status, upstream_cost_usd: cost } = row;
  const outcome = (expected: number | null, result: AuditResult): TaskAudit => ({
    expected,
    difference: expected === null ? null : charged - expected,
    shortfall: result === "capped" && expected !== null ? expected - charged : 0,
    result,
  });
  if (status === "failed") {
    return outcome(0, charged === 0 ? "refunded" : "mismatch");
  }
  if (status !== "succeeded") {
    return outcome(null, "running");
  }
  if (rate === null) {
    return outcome(null, "fixed_price");
  }
  if (cost === null) {
    const relayed = row.gateway_channel_id !== null && row.channel_id !== null && row.channel_id !== row.gateway_channel_id;
    return outcome(null, relayed ? "relay" : "unknown_cost");
  }
  const expected = creditsForCost(cost, rate);
  // 只有收到了预计的全额，或只交付了一部分图片（上限按张数减少），才说明是被上限截断
  const atCap = charged === row.credits_quoted || row.quantity === null || row.images < row.quantity;
  return outcome(expected, charged === expected ? "matched" : charged < expected && atCap ? "capped" : "mismatch");
}
