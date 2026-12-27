// 卡密兑换的设置。不读数据库，由 lib/db.ts 传入保存的内容。

export interface RedeemSettings {
  enabled: boolean;
  /** 发卡网店铺的地址，没有时为空 */
  purchaseUrl: string;
  description: string;
  maxQuantity: number;
  maxCreditsPerCode: number;
}

/** 设置里的上限本身不能超过这些。单张积分与“调整余额”的上限相同 */
export const redeemHardLimits = {
  quantity: 5_000,
  creditsPerCode: 10_000_000,
  uses: 100_000,
  /** 一批合计（积分 × 次数 × 张数）。不设的话，几批就能让全站合计超出能精确表示的整数，列表随之打不开 */
  creditsPerBatch: 1_000_000_000,
};

const defaults: RedeemSettings = { enabled: false, purchaseUrl: "", description: "", maxQuantity: 500, maxCreditsPerCode: 100_000 };

export function parseRedeemSettings(saved: string | null): RedeemSettings {
  if (!saved) {
    return defaults;
  }
  try {
    return { ...defaults, ...(JSON.parse(saved) as Partial<RedeemSettings>) };
  } catch {
    return defaults; // 内容损坏时按未开启处理
  }
}

/** 店铺地址常带参数，因此保留；不能带账号密码。不是 http(s) 地址时返回 null */
export function normalizePurchaseUrl(text: string): string | null {
  if (!URL.canParse(text)) {
    return null;
  }
  const url = new URL(text);
  return ["http:", "https:"].includes(url.protocol) && url.username === "" && url.password === "" ? url.href : null;
}
