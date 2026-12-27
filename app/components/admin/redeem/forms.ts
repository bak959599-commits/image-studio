// 生成卡密、接口密钥和卡密设置的表单：换算、提交前的检查，以及只提交改过的字段。以服务端的校验（lib/redeem-schemas.ts）为准。
import { redeemHardLimits } from "@/lib/redeem-settings";
import type { AdminRedeemSettings, RedeemKey } from "@/lib/redeem-types";

/** 只接受正整数；空白或写错时返回 null */
export function wholeNumber(text: string): number | null {
  const typed = text.normalize("NFKC").trim();
  return /^[1-9]\d{0,14}$/.test(typed) ? Number(typed) : null;
}

export const expiryChoices = [["", "长期有效"], ["7", "7 天"], ["30", "30 天"], ["90", "90 天"], ["365", "1 年"], ["custom", "指定时间"]] as const;

/** 有效期换成接口要的 ISO 时间；custom 是 datetime-local 输入框里的当地时间，没有填好时返回 undefined */
export function expiryTime(choice: string, custom: string, now = Date.now()): string | null | undefined {
  if (choice === "") {
    return null;
  }
  const time = choice === "custom" ? new Date(custom).getTime() : now + Number(choice) * 86_400_000;
  return Number.isNaN(time) ? undefined : new Date(time).toISOString();
}

export interface GenerateDraft {
  credits: string;
  quantity: string;
  maxUses: string;
  prefix: string;
  expiry: string;
  expiryCustom: string;
}

/** 一批合计多少积分；还没有填好时为 null */
export function batchTotal({ credits, maxUses, quantity }: Pick<GenerateDraft, "credits" | "quantity" | "maxUses">): number | null {
  const [each, count, uses] = [wholeNumber(credits), wholeNumber(quantity), wholeNumber(maxUses)];
  return each && count && uses ? each * count * uses : null;
}

/** 超出上限或写错时指出是哪一项；还没有填的不算错，由按钮的禁用状态表示 */
export function generateProblem(draft: GenerateDraft, { maxCreditsPerCode, maxQuantity }: Pick<AdminRedeemSettings, "maxCreditsPerCode" | "maxQuantity">, unit: string, now = Date.now()): string | null {
  const read = (text: string, name: string, max: number): string | null => {
    const value = wholeNumber(text);
    return text.trim() === "" ? null : value === null ? `${name}需要是大于 0 的整数` : value > max ? `${name}不能超过 ${max}` : null;
  };
  const total = batchTotal(draft);
  const expires = expiryTime(draft.expiry, draft.expiryCustom, now);
  return (
    read(draft.credits, `每张的${unit}`, maxCreditsPerCode) ??
    read(draft.quantity, "数量", maxQuantity) ??
    read(draft.maxUses, "可兑换次数", redeemHardLimits.uses) ??
    (/^[A-Za-z0-9]{0,10}$/.test(draft.prefix.trim()) ? null : "前缀只能是字母和数字，最多 10 位") ??
    (total !== null && total > redeemHardLimits.creditsPerBatch ? `一批合计不能超过 ${redeemHardLimits.creditsPerBatch} ${unit}` : null) ??
    (expires && new Date(expires).getTime() <= now ? "有效期已经过去了" : null)
  );
}

// ---- 接口密钥 ----

export interface KeyDraft {
  name: string;
  dailyCredits: string;
  maxCreditsPerCall: string;
  /** 每行一个，也可以用逗号或空格隔开 */
  allowedIps: string;
}

export const emptyKey: KeyDraft = { name: "", dailyCredits: "", maxCreditsPerCall: "", allowedIps: "" };
export const draftOfKey = ({ allowedIps, dailyCredits, maxCreditsPerCall, name }: RedeemKey): KeyDraft => ({
  name, dailyCredits: String(dailyCredits), maxCreditsPerCall: String(maxCreditsPerCall), allowedIps: allowedIps.join("\n"),
});

export const readIps = (text: string): string[] => [...new Set(text.normalize("NFKC").split(/[\s,;、]+/).filter(Boolean))];

/** 只是粗查，是不是真的地址由服务端判断 */
const looksLikeIp = (text: string): boolean => /^(\d{1,3}(\.\d{1,3}){3}|[0-9a-f:.]*:[0-9a-f:.]*)(\/\d{1,3})?$/i.test(text);

export function keyProblem({ allowedIps, dailyCredits, maxCreditsPerCall, name }: KeyDraft): string | null {
  const [daily, call] = [wholeNumber(dailyCredits), wholeNumber(maxCreditsPerCall)];
  const wrong = readIps(allowedIps).find((ip) => !looksLikeIp(ip));
  if (name.trim().length > 40) return "名称最多 40 个字";
  if (dailyCredits.trim() !== "" && daily === null) return "每日上限需要是大于 0 的整数";
  if (maxCreditsPerCall.trim() !== "" && call === null) return "单次上限需要是大于 0 的整数";
  if ((daily ?? 0) > redeemHardLimits.creditsPerBatch || (call ?? 0) > redeemHardLimits.creditsPerBatch) return `上限不能超过 ${redeemHardLimits.creditsPerBatch}`;
  if (daily && call && call > daily) return "单次上限不能超过每日上限";
  if (wrong) return `“${wrong}”不是 IP 地址，例如 203.0.113.7 或 203.0.113.0/24`;
  return readIps(allowedIps).length > 20 ? "来源 IP 最多 20 个" : null;
}

export interface KeyFields {
  name: string;
  dailyCredits: number;
  maxCreditsPerCall: number;
  allowedIps: string[];
}

/** 都填好时返回要提交的内容，否则为 null */
export function readKey(draft: KeyDraft): KeyFields | null {
  const [dailyCredits, maxCreditsPerCall] = [wholeNumber(draft.dailyCredits), wholeNumber(draft.maxCreditsPerCall)];
  return draft.name.trim() && dailyCredits && maxCreditsPerCall && !keyProblem(draft) ? { name: draft.name.trim(), dailyCredits, maxCreditsPerCall, allowedIps: readIps(draft.allowedIps) } : null;
}

const isSame = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

/** 只提交改过的：多提交一项“调高上限”会让管理员白白输入一次密码 */
export function keyPatch(saved: RedeemKey, next: KeyFields): Partial<KeyFields> {
  return Object.fromEntries(Object.entries(next).filter(([field, value]) => !isSame(value, saved[field as keyof KeyFields])));
}

/** 近 24 小时发出的积分占上限多少；接近上限或被拒绝较多时要醒目 */
export function keyUsage({ callsLast24h, dailyCredits, issuedLast24h }: Pick<RedeemKey, "callsLast24h" | "dailyCredits" | "issuedLast24h">): { nearLimit: boolean; manyRefused: boolean } {
  return { nearLimit: issuedLast24h.credits >= dailyCredits * 0.8, manyRefused: callsLast24h.refused >= 5 && callsLast24h.refused >= callsLast24h.total * 0.2 };
}

// ---- 设置 ----

export type SettingsDraft = Pick<AdminRedeemSettings, "enabled" | "purchaseUrl" | "description"> & { maxQuantity: string; maxCreditsPerCode: string };
export type SettingsPatch = Partial<Omit<AdminRedeemSettings, "alerts">>;

export const draftOfSettings = ({ description, enabled, maxCreditsPerCode, maxQuantity, purchaseUrl }: AdminRedeemSettings): SettingsDraft => ({
  enabled, purchaseUrl, description, maxQuantity: String(maxQuantity), maxCreditsPerCode: String(maxCreditsPerCode),
});

export function redeemSettingsProblem({ description, maxCreditsPerCode, maxQuantity, purchaseUrl }: SettingsDraft): { field: keyof SettingsDraft; text: string } | null {
  const [quantity, credits] = [wholeNumber(maxQuantity), wholeNumber(maxCreditsPerCode)];
  if (purchaseUrl.trim() !== "" && !/^https?:\/\/[^\s/?#@]+([/?#]\S*)?$/i.test(purchaseUrl.trim())) return { field: "purchaseUrl", text: "购买链接需要以 http:// 或 https:// 开头，不能带账号密码" };
  if (purchaseUrl.trim().length > 500) return { field: "purchaseUrl", text: "购买链接最多 500 个字符" };
  if (description.trim().length > 500) return { field: "description", text: "说明最多 500 个字" };
  if (!quantity || quantity > redeemHardLimits.quantity) return { field: "maxQuantity", text: `需要是 1 到 ${redeemHardLimits.quantity} 的整数` };
  if (!credits || credits > redeemHardLimits.creditsPerCode) return { field: "maxCreditsPerCode", text: `需要是 1 到 ${redeemHardLimits.creditsPerCode} 的整数` };
  return null;
}

export function redeemSettingsPatch(saved: AdminRedeemSettings, draft: SettingsDraft): SettingsPatch {
  const next = { enabled: draft.enabled, purchaseUrl: draft.purchaseUrl.trim(), description: draft.description.trim(), maxQuantity: wholeNumber(draft.maxQuantity), maxCreditsPerCode: wholeNumber(draft.maxCreditsPerCode) };
  return Object.fromEntries(Object.entries(next).filter(([field, value]) => value !== null && value !== saved[field as keyof typeof next]));
}
