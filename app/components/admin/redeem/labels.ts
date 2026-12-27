import type { AdminRedeemCode, RedeemAlert, RedeemCall, RedeemCodeStatus, RedeemConfirmKind, RedeemHistory, RedeemLogAction, RedeemSource } from "@/lib/redeem-types";

/** 颜色的含义见 app/palette.css：可用是绿色，停用和过期是灰色，作废不能恢复，用红色 */
export const codeStatus: Record<RedeemCodeStatus, { label: string; tone: "success" | "neutral" | "warning" | "danger" }> = {
  active: { label: "可用", tone: "success" },
  used: { label: "已用完", tone: "neutral" },
  disabled: { label: "已停用", tone: "warning" },
  voided: { label: "已作废", tone: "neutral" },
  expired: { label: "已过期", tone: "neutral" },
};

const scopeLabels: Record<NonNullable<AdminRedeemCode["disabledScope"]>, string> = { single: "单独停用", batch: "随批次停用", key: "随密钥停用" };

/** 停用的要写明是怎样停用的：它决定启用批次或密钥时会不会一起恢复 */
export const statusLabel = ({ disabledScope, status }: Pick<AdminRedeemCode, "status" | "disabledScope">): string =>
  status === "disabled" && disabledScope ? scopeLabels[disabledScope] : codeStatus[status].label;

export const sourceLabels: Record<RedeemSource, string> = { generated: "后台生成", manual: "手动添加", api: "接口生成" };

export const logLabels: Record<RedeemLogAction, string> = {
  generated: "后台生成",
  added: "手动添加",
  issued: "接口生成",
  exported: "导出",
  disabled: "停用",
  enabled: "启用",
  voided: "作废",
  deleted: "删除",
  settings: "修改设置",
  key_created: "创建密钥",
  key_changed: "修改密钥",
  key_deleted: "删除密钥",
  guessing: "大量兑换失败",
};

export const historyLabels: Record<RedeemHistory["action"], string> = { disabled: "停用", enabled: "启用", voided: "作废", deleted: "删除" };

export const callLabels: Record<RedeemCall["action"], string> = { issue: "生成", replay: "重取", query: "查询", void: "作废" };

const callErrors: Record<string, string> = {
  invalid_request: "参数不对",
  too_many_codes: "超过单次张数上限",
  too_many_credits: "超过单张上限",
  invalid_api_key: "密钥不正确",
  api_key_disabled: "密钥已停用",
  ip_not_allowed: "来源地址不允许",
  call_limit_exceeded: "超过单次上限",
  daily_limit_exceeded: "超过每日上限",
  redeem_disabled: "卡密兑换没有开启",
  code_not_found: "没有这张卡密",
  request_id_conflict: "去重标识用过了，参数不同",
  request_id_expired: "去重标识超过 24 小时",
  request_id_locked: "重取太多，暂时不返回卡密",
  already_redeemed: "已经兑换，不能作废",
  request_too_large: "请求内容太大",
  rate_limited: "调用太频繁",
  internal_error: "服务器出错",
};
export const callResult = ({ error, status }: Pick<RedeemCall, "error" | "status">): string => (error === null ? "成功" : `${callErrors[error] ?? error}（${status}）`);

/** 手动添加时，管理员确认之后仍可以添加的几种 */
export const confirmLabels = (unit: string): Record<RedeemConfirmKind, { name: string; accept: string }> => ({
  weak: { name: "容易被猜到", accept: "我知道别人可能猜中，仍然添加" },
  unclear: { name: `末尾像是${unit}`, accept: `末尾的数字是卡密的一部分，不是${unit}` },
  reused: { name: "以前停用后删除过", accept: "这些可以重新使用" },
});

/** 密钥只有中间这一段可以公开，用来分辨是哪一个 */
export const keyHint = (id: string): string => `isk_${id}_…`;

/** 兑换记录里的用户 */
export const redeemer = ({ userEmail, userName }: { userName: string | null; userEmail: string | null }): string => (userName === null ? "已删除的用户" : `${userName}（${userEmail}）`);

/** 值得留意的情况怎么说。时间另外显示 */
export function alertText({ count, createdBy, keyName, kind }: RedeemAlert): string {
  const key = `密钥“${keyName ?? ""}”`;
  return {
    guessing: `近 24 小时有 ${count} 次出现一小时内大量兑换失败，可能有人在猜卡密。请检查有没有手动添加的短卡密，必要时停用`,
    key_limit: `${key}近 24 小时有 ${count} 次因为超过上限被拒绝。不是你自己在大量发卡的话，请停用这个密钥`,
    key_ip: `${key}近 24 小时有 ${count} 次从不允许的地址调用，可能已经泄露`,
    key_replay: `${key}近 24 小时至少有 ${count} 次去重标识对不上、已过期或重取太多。脚本没有改过的话，可能有人在用它试探以前的订单`,
    key_unknown: `近 24 小时至少有 ${count} 次用不存在的密钥调用开放接口。刚删除过密钥、脚本还没有更新时也会这样`,
    key_created: `近 7 天新建了${key}（${createdBy ?? ""}）。不是自己人建的，请删除它，并停用它生成的卡密`,
  }[kind];
}
