// 支付设置的表单：提交前的检查，以及只提交改过的字段。最终以服务端的校验（lib/recharge-schemas.ts）为准。
import { formatFen, parseYuan } from "@/lib/money";
import type { AdminRechargeSettings } from "@/lib/recharge-types";

export interface SettingsDraft {
  enabled: boolean;
  gatewayUrl: string;
  merchantId: string;
  /** 只写不读：留空表示不改 */
  merchantKey: string;
  methods: AdminRechargeSettings["methods"];
  /** 用逗号或空格隔开 */
  presets: string;
  minAmount: string;
  maxAmount: string;
  titleTemplate: string;
}

export type SettingsPatch = Partial<Omit<SettingsDraft, "presets"> & { presets: string[] }>;
export interface SettingsProblem {
  field: keyof SettingsDraft;
  text: string;
}

export const titlePlaceholders = [["{amount}", "金额"], ["{credits}", "得到多少"], ["{unit}", "积分名称"], ["{site}", "站点名称"]] as const;

export function draftOf({ enabled, gatewayUrl, maxAmount, merchantId, methods, minAmount, presets, titleTemplate }: AdminRechargeSettings): SettingsDraft {
  return { enabled, gatewayUrl, merchantId, merchantKey: "", methods, presets: presets.map(shorten).join("，"), minAmount, maxAmount, titleTemplate };
}

const shorten = (amount: string): string => amount.replace(/\.00$/, "");
/** "10" -> "10.00"；看不懂的原样返回，由服务端指出 */
const normalize = (amount: string): string => {
  const typed = amount.normalize("NFKC").trim(); // 全角数字和小数点，与充值页的金额框一致
  const fen = parseYuan(typed);
  return fen === null ? typed : formatFen(fen);
};

export function readPresets(text: string): string[] {
  const amounts = text.normalize("NFKC").split(/[\s,、;]+/).filter(Boolean).map(normalize);
  return [...new Set(amounts)].sort((left, right) => (parseYuan(left) ?? 0) - (parseYuan(right) ?? 0));
}

const isSame = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);
const plainMethods = (methods: SettingsDraft["methods"]) => methods.map(({ enabled, label, type }) => ({ type: type.trim(), label: label.trim(), enabled }));

/** 只包含改过的字段。多提交网关、商户号或密钥会让管理员白白输入一次密码 */
export function settingsPatch(saved: AdminRechargeSettings, draft: SettingsDraft): SettingsPatch {
  const next: Omit<Required<SettingsPatch>, "merchantKey"> = {
    enabled: draft.enabled,
    gatewayUrl: draft.gatewayUrl.trim(),
    merchantId: draft.merchantId.trim(),
    methods: plainMethods(draft.methods),
    presets: readPresets(draft.presets),
    minAmount: normalize(draft.minAmount),
    maxAmount: normalize(draft.maxAmount),
    titleTemplate: draft.titleTemplate.trim(),
  };
  const before: typeof next = { ...saved, methods: plainMethods(saved.methods) };
  const changed = Object.entries(next).filter(([field, value]) => !isSame(value, before[field as keyof typeof next]));
  return { ...Object.fromEntries(changed), ...(draft.merchantKey.trim() ? { merchantKey: draft.merchantKey.trim() } : {}) };
}

/** 改了网关地址要重新填密钥：查单会把密钥发给网关 */
export const needsNewKey = (saved: AdminRechargeSettings, draft: SettingsDraft): boolean =>
  saved.merchantKeyConfigured && draft.gatewayUrl.trim() !== saved.gatewayUrl;

function gatewayProblem(address: string): string | null {
  let url: URL | null;
  try {
    url = new URL(address);
  } catch {
    url = null;
  }
  if (!url || !/^https?:$/.test(url.protocol) || url.username || url.password || url.search || url.hash) {
    return "网关地址必须以 http:// 或 https:// 开头，不能带账号、参数或 #，例如 https://pay.example.com";
  }
  return address.length > 300 ? "网关地址最多 300 个字符" : null;
}

/** 提交前先检查一遍，直接指出是哪一项；没有问题时返回 null */
export function settingsProblem(saved: AdminRechargeSettings, draft: SettingsDraft): SettingsProblem | null {
  const { gatewayUrl, maxAmount, merchantId, merchantKey, methods, minAmount, presets, titleTemplate } = settingsPatch(saved, draft);
  const problem = (field: SettingsProblem["field"], text: string): SettingsProblem => ({ field, text });
  if (gatewayUrl) {
    const text = gatewayProblem(gatewayUrl);
    if (text) return problem("gatewayUrl", text);
  }
  if (merchantId !== undefined && !/^[A-Za-z0-9_-]{0,64}$/.test(merchantId)) {
    return problem("merchantId", "商户号只能有字母、数字、下划线和短横线，最多 64 位");
  }
  if (merchantKey !== undefined && !/^[\x21-\x7e]{8,256}$/.test(merchantKey)) {
    return problem("merchantKey", "商户密钥需要 8 到 256 个字符，不能有空格和中文");
  }
  if (!merchantKey && needsNewKey(saved, draft)) {
    return problem("merchantKey", "修改网关地址时需要重新填写商户密钥");
  }
  if (methods) {
    if (methods.length < 1 || methods.length > 10) return problem("methods", "支付方式需要有 1 到 10 种");
    if (methods.some(({ type }) => !/^[A-Za-z0-9][A-Za-z0-9._-]{0,29}$/.test(type))) {
      return problem("methods", "支付方式的代码只能有字母、数字、点、下划线和短横线，以字母或数字开头，最多 30 位，例如 alipay");
    }
    if (methods.some(({ label }) => label === "" || label.length > 20)) return problem("methods", "支付方式的名称需要 1 到 20 个字");
    if (new Set(methods.map(({ type }) => type)).size !== methods.length) return problem("methods", "支付方式的代码不能重复");
  }
  const [min, max] = [parseYuan(minAmount ?? saved.minAmount), parseYuan(maxAmount ?? saved.maxAmount)];
  const amountText = "金额需要大于 0，不超过 100000 元，最多两位小数";
  if (!min) return problem("minAmount", amountText);
  if (!max) return problem("maxAmount", amountText);
  if (min > max) return problem("minAmount", "最小金额不能大于最大金额");
  const amounts = presets ?? saved.presets;
  if (amounts.length > 12) return problem("presets", "预设金额最多 12 个");
  if (amounts.some((amount) => !parseYuan(amount))) return problem("presets", amountText);
  if (amounts.some((amount) => (parseYuan(amount) ?? 0) < min || (parseYuan(amount) ?? 0) > max)) {
    return problem("presets", `预设金额需要在 ${formatFen(min)} 到 ${formatFen(max)} 元之间`);
  }
  if (titleTemplate !== undefined) {
    if (titleTemplate === "" || titleTemplate.length > 60) return problem("titleTemplate", "订单标题需要 1 到 60 个字");
    if ([...titleTemplate.matchAll(/\{\w*\}/g)].some(([name]) => !titlePlaceholders.some(([known]) => known === name))) {
      return problem("titleTemplate", `订单标题只能使用这些占位符：${titlePlaceholders.map(([name]) => name).join("、")}`);
    }
  }
  return null;
}

/** 付款通知会发到别的地址，付款不会自动到账。从 localhost 打开后台时不同是正常的，因此只提醒 */
export const isOtherOrigin = (notifyUrl: string, origin: string): boolean => {
  try {
    return new URL(notifyUrl).origin !== origin;
  } catch {
    return true;
  }
};
