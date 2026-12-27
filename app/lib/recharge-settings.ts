// 充值设置的解析、校验和默认值。不读数据库，由 lib/db.ts 和 lib/recharge.ts 使用。
import { canQueryGateway } from "./epay";
import type { EpayAccount } from "./epay";
import type { RechargeMethod } from "./recharge-types";

export interface RechargeSettings extends EpayAccount {
  enabled: boolean;
  methods: Array<RechargeMethod & { enabled: boolean }>;
  presetFen: number[];
  minFen: number;
  maxFen: number;
  titleTemplate: string;
}

export const defaultRechargeSettings: RechargeSettings = {
  enabled: false,
  gatewayUrl: "",
  merchantId: "",
  merchantKey: "",
  signType: "MD5",
  methods: [
    { type: "alipay", label: "支付宝", enabled: true },
    { type: "wxpay", label: "微信支付", enabled: true },
    { type: "qqpay", label: "QQ 钱包", enabled: false },
  ],
  presetFen: [1_000, 3_000, 5_000, 10_000],
  minFen: 100,
  maxFen: 200_000,
  titleTemplate: "积分充值 {amount} 元",
};

export function parseRechargeSettings(json: string | null, merchantKey: string | null): RechargeSettings {
  let saved: Partial<RechargeSettings> = {};
  try {
    saved = (JSON.parse(json ?? "{}") as Partial<RechargeSettings> | null) ?? {};
  } catch {
    // 无法解析时按未配置处理
  }
  return { ...defaultRechargeSettings, ...saved, merchantKey: merchantKey ?? "" };
}

/** 去掉结尾的斜杠和 submit.php；不是干净的 http(s) 地址时返回 null */
export function normalizeGatewayUrl(raw: string): string | null {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return null;
  }
  if (!["http:", "https:"].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    return null;
  }
  return `${url.origin}${url.pathname.replace(/\/(submit|mapi|api)\.php$/, "").replace(/\/+$/, "")}`;
}

/** 通知和返回地址不能带参数：部分平台不支持 */
export function callbackUrls(appBaseUrl: string): { notifyUrl: string; returnUrl: string } | null {
  const base = normalizeGatewayUrl(appBaseUrl);
  return base && !base.includes("&") ? { notifyUrl: `${base}/api/pay/notify`, returnUrl: `${base}/api/pay/return` } : null;
}

/** 开启充值前还缺少的配置 */
export function missingRechargeSettings(settings: RechargeSettings, appBaseUrl: string): string[] {
  return [
    settings.gatewayUrl ? "" : "网关地址",
    settings.merchantId ? "" : "商户号",
    settings.merchantKey ? "" : "商户密钥",
    settings.methods.some((method) => method.enabled) ? "" : "至少一种支付方式",
    callbackUrls(appBaseUrl) ? "" : "站点地址（环境变量 APP_BASE_URL）",
  ].filter(Boolean);
}

export function rechargeWarnings(settings: RechargeSettings, appBaseUrl: string): string[] {
  return [
    settings.gatewayUrl && !canQueryGateway(settings.gatewayUrl)
      ? "网关地址不是 https：查单会明文发送商户密钥，因此不能向平台查单，到账只凭平台通知的签名，这些订单都会标为“平台未确认”。付款后跳回的地址带有同样的签名，平台退款或预授权没有扣成时，用户可以拿它冒充通知，本站识别不了。请尽量换用 https 的网关"
      : "",
    settings.merchantKey && settings.merchantKey.length < 16 ? "商户密钥过短，签名可能被暴力破解，建议在平台重置为 32 位随机密钥" : "",
    appBaseUrl.startsWith("http://") ? "站点地址不是 https，付款通知会明文传输" : "",
  ].filter(Boolean);
}

/** 订单是否属于现在的收款账户。不同平台可能分配相同的商户号，因此两项都要相同 */
export function isCurrentAccount(order: { merchant_id: string; gateway_url: string }, settings: Pick<RechargeSettings, "merchantId" | "gatewayUrl">): boolean {
  return order.merchant_id === settings.merchantId && order.gateway_url === settings.gatewayUrl;
}

export function isRechargeOpen(settings: RechargeSettings, appBaseUrl: string): boolean {
  return settings.enabled && missingRechargeSettings(settings, appBaseUrl).length === 0;
}

export const titlePlaceholders = ["amount", "credits", "unit", "site"] as const;

/**
 * 商品名称：去掉会破坏签名或被平台转义的字符。平台保存时最多 64 个字符（有的按 127 字节），也存不下 emoji 这类四字节字符；
 * 存下来的与提交的不同，用户第二次打开付款链接就会被拒绝（“支付参数有变化”），因此这里先处理好。
 */
export function renderOrderTitle(template: string, values: Record<(typeof titlePlaceholders)[number], string>): string {
  const text = template
    .replace(/\{(\w+)\}/g, (match, name: string) => (name in values ? values[name as keyof typeof values] : match))
    .replace(/[&=<>"'`\\#%+\p{C}\u{10000}-\u{10FFFF}]/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  let title = "";
  for (const character of text) {
    if (title.length >= 64 || Buffer.byteLength(title + character) > 120) {
      break;
    }
    title += character;
  }
  return title.trim() || "积分充值";
}
