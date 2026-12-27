// 手动添加卡密：只要有一行有问题就一张都不保存。必须改的先改；只是需要留意的，管理员按种类逐个确认后再提交。
// 不依赖界面，便于测试。
import { redeemConfirmKinds } from "@/lib/redeem-types";
import type { RedeemConfirmKind, RedeemLineProblem } from "@/lib/redeem-types";

export interface LineProblems {
  error: string;
  problems: RedeemLineProblem[];
  counts: Partial<Record<RedeemLineProblem["kind"], number>>;
}

export interface ManualReview extends LineProblems {
  /** 有必须改的行：这时不能靠确认通过 */
  mustFix: boolean;
  /** 之前几次提交时已经确认过的 */
  accepted: RedeemConfirmKind[];
  /** 这一次勾选的，一开始都没有勾 */
  ticked: RedeemConfirmKind[];
}

/** 管理员确认之后仍可以添加；其他的必须改 */
export const canConfirm = ({ kind }: Pick<RedeemLineProblem, "kind">): boolean => redeemConfirmKinds.some((item) => item === kind);

/** 接口的答复里要管理员逐行看的内容；其他错误返回 null */
export function readProblems(code: string | null, body: unknown): (LineProblems & { mustFix: boolean }) | null {
  if (code !== "invalid_lines" && code !== "needs_confirmation") {
    return null;
  }
  const { counts = {}, error = "", problems = [] } = (body ?? {}) as Partial<LineProblems>;
  // 接口按行号排列；必须改的放到最前面，一眼能看到
  return { counts, error, problems: [...problems.filter((item) => !canConfirm(item)), ...problems.filter(canConfirm)], mustFix: code === "invalid_lines" };
}

export const startReview = (found: LineProblems & { mustFix: boolean }, before: ManualReview | null): ManualReview => ({
  ...found,
  accepted: before ? [...new Set([...before.accepted, ...before.ticked])] : [],
  ticked: [],
});

/** 这次要确认哪几种 */
export const kindsToConfirm = ({ counts, mustFix }: ManualReview): RedeemConfirmKind[] => (mustFix ? [] : redeemConfirmKinds.filter((kind) => (counts[kind] ?? 0) > 0));

export const toggleKind = (review: ManualReview, kind: RedeemConfirmKind): ManualReview => ({
  ...review,
  ticked: review.ticked.includes(kind) ? review.ticked.filter((item) => item !== kind) : [...review.ticked, kind],
});

/** 每一种都勾了才能再提交；有必须改的行时要先改内容（改了内容，之前的结果就作废，见界面） */
export const canResubmit = (review: ManualReview): boolean => !review.mustFix && kindsToConfirm(review).every((kind) => review.ticked.includes(kind));

export const confirmOf = (review: ManualReview | null): RedeemConfirmKind[] => (review ? [...new Set([...review.accepted, ...review.ticked])] : []);

/** 接口最多列出 100 条。确认是按种类生效的，勾选后没有列出来的那些也会一起放行，必须说清楚还有多少 */
export const hiddenLines = ({ counts, problems }: LineProblems, kind: RedeemLineProblem["kind"]): number => Math.max(0, (counts[kind] ?? 0) - problems.filter((item) => item.kind === kind).length);

/** 问题所在那一行的原文，和提示放在一起看 */
export const lineText = (text: string, line: number): string => (text.split(/\r\n|\r|\n/)[line - 1] ?? "").trim();
