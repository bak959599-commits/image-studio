// 停用、启用、作废、删除卡密：对象、说明和结果怎么说。不依赖界面，便于测试。
import type { RedeemLogAction } from "@/lib/redeem-types";

export type CodeAction = "disable" | "enable" | "void" | "delete";

/** 对哪些卡密操作 */
export type CodeTarget =
  | { kind: "ids"; ids: string[]; label: string }
  | { kind: "batch"; batchId: string; label: string }
  | { kind: "key"; keyId: string; label: string };

export const actionLabels: Record<CodeAction, string> = { disable: "停用", enable: "启用", void: "作废", delete: "删除" };

/** 停用和作废容易弄混：买家退款要用作废 */
export const actionMeanings: Record<CodeAction, string> = {
  disable: "暂时不能兑换，之后还可以启用。买家要退款时不要用它。已经过期的也会一起停用。",
  void: "永久不能兑换，也不能再启用。买家退款用它：先作废，再退钱。已经过期的也会一起作废。",
  enable: "恢复成可以兑换。",
  delete: "从列表里去掉，用于清理没有卖出的。兑换过的和作废的不会删除。",
};

/**
 * 事先只能说一共有多少张，不能说会处理多少张：已用完的会跳过，已过期的却会一起处理，数“可用”的张数会说少。
 * total 为 null 表示正在查，undefined 表示没有查到
 */
export const totalText = (total: number | null | undefined): string =>
  total === null ? "正在数一共有多少张…" : `${total === undefined ? "没有查到一共有多少张" : `一共有 ${total} 张`}。不适用的会跳过，处理完会告诉你实际处理了多少张。`;

export const isPermanent = (action: CodeAction): boolean => action === "void" || action === "delete";

/** 哪些会跳过。skipped 不为 0 时告诉管理员 */
export function skipReason(action: CodeAction, target: CodeTarget["kind"]): string {
  if (action === "enable") {
    const narrower = { ids: "", batch: "单独停用的不会随批次恢复，要选中它们单独启用；", key: "按批次停用的和单独停用的不会随密钥恢复，要按批次或单独启用；" }[target];
    return `${narrower}作废的永远不能恢复`;
  }
  return { disable: "已用完、已作废的，以及已经停用着的", void: "已用完和已经作废的", delete: "兑换过的和作废的，必须留下记录" }[action];
}

export function actionBody(action: CodeAction, target: CodeTarget, { reason, since }: { reason: string; since: string | null }): Record<string, unknown> {
  const scope = target.kind === "ids" ? { ids: target.ids } : target.kind === "batch" ? { batchId: target.batchId } : { keyId: target.keyId, ...(since ? { since } : {}) };
  return { action, ...scope, reason: reason.trim() };
}

export function actionResult(action: CodeAction, target: CodeTarget["kind"], { changed, skipped }: { changed: number; skipped: number }): string {
  const done = `已${actionLabels[action]} ${changed} 张`;
  return skipped > 0 ? `${done}，跳过 ${skipped} 张：${skipReason(action, target)}。` : `${done}。`;
}

/** 在操作记录里叫什么 */
export const logActions = { disable: "disabled", enable: "enabled", void: "voided", delete: "deleted" } as const satisfies Record<CodeAction, RedeemLogAction>;

/**
 * 没有收到结果时怎么办。张数多时分批处理，写在同一条记录里，记录里的张数就是已经处理的。
 * 按密钥处理的往往涉及几个批次，那条记录没有批次编号，要按密钥编号认。
 */
export function lostActionText(action: CodeAction, target: CodeTarget): string {
  const which = { ids: "最新的一条", batch: "这个批次最新的一条", key: `标着密钥 ${target.kind === "key" ? target.keyId : ""} 的最新一条` }[target.kind];
  return `没有收到结果，可能已经处理了一部分。请到操作记录的“${actionLabels[action]}”里找${which}，上面的张数就是已经处理的；需要时再执行一次，不会重复处理。`;
}
