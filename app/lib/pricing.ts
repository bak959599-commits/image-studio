// 积分定价：前后端共用的纯函数。约定 1 积分 = ¥0.01。
import {
  billingTier,
  coerceQuality,
  coerceResolution,
  coerceSizeOption,
  isCustomResolution,
  resolutionTiers,
  resolveModelSize,
  supportedSizeOptions,
  tierOfSize,
  tierPixels,
} from "./model-capabilities";
import type { PublicModelCapabilities, ResolutionTier } from "./model-capabilities";
import type { ImageSizeOption } from "./image-options";
import { outputTokens } from "./token-model";
import type { TokenModel } from "./token-model";

export const creditsPerYuan = 100;
export const defaultUsdCnyRate = 7.2;
export const defaultPriceMarkup = 1.2;

/**
 * 价格规则，三种计价方式：
 * usage 为 true 时按量计费：先按公式报出上限，完成后按上游实际成本结算；cells 和 base 保留但不生效，便于切换回来。
 * 否则 cells 为空时是统一价：每张 base 积分。
 * cells 不为空时是“画质 × 分辨率”定价表，键为 "画质|档位"（例如 "high|4K"，不支持画质的模型用 "|2K"）。
 * 上游成本不是画质系数 × 分辨率系数的乘积，所以逐格定价；没有填写的组合不开放给用户，base 不生效。
 */
export interface ModelPrice {
  usage: boolean;
  base: number;
  cells: Record<string, number>;
  /** 有定价表时，画质或尺寸留给模型自动决定的单张价格；null 表示不允许自动 */
  auto: number | null;
  /**
   * 图生图时每张参考图的附加费，每个任务收一次。
   * 按量计费时是每张参考图的预估费用，只影响报价上限：上游没有公布参考图的 token 公式。
   */
  referenceSurcharge: number;
}

/** 按量计费的费率，已折算为积分；成本、汇率和加价不单独下发给用户 */
export interface UsageRates {
  tokenModel: TokenModel;
  creditsPerTextToken: number;
  creditsPerImageToken: number;
}

/** 网关公布的上游价格（美元） */
export interface UpstreamPricing {
  inputTextPerMtok: number | null;
  inputImagePerMtok: number | null;
  outputImagePerMtok: number | null;
  perImage: Array<{ quality: string; size: string; usd: number }>;
  /** 任意尺寸的输出 token 公式；没有公布时不能按量计费 */
  tokenModel?: TokenModel;
}

export interface PriceSettings {
  usdCnyRate: number;
  priceMarkup: number;
}

export interface PriceRequest {
  size: string;
  resolution: string;
  quality: string | null;
  quantity: number;
  referenceCount: number;
  /** 实际发送的全部文字的估算 token，见 requestTextTokens；只有按量计费时使用 */
  textTokens: number;
}

/** 按量计费时单张报价的组成，未取整 */
export interface UsageParts {
  image: number;
  text: number;
  reference: number;
}

export type PriceQuote =
  | {
      error: null;
      /** 按量计费时未取整：只对整个任务的总价取整一次 */
      perImage: number;
      surcharge: number;
      /** 整数积分；按量计费时是预计费用，也是最多会收取的金额 */
      total: number;
      tier: ResolutionTier;
      /** 只有按量计费才有：完成后按实际用量结算 */
      usage: UsageParts | null;
    }
  | { error: string };

export function priceCellKey(quality: string, tier: ResolutionTier): string {
  return `${quality}|${tier}`;
}

function validPrice(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? Math.min(value, 10_000_000) : null;
}

export function normalizePrice(value: unknown, fallbackBase = 1): ModelPrice {
  const input = (typeof value === "object" && value !== null ? value : {}) as Partial<Record<keyof ModelPrice, unknown>>;
  const cells: Record<string, number> = {};
  if (typeof input.cells === "object" && input.cells !== null) {
    for (const [key, cell] of Object.entries(input.cells)) {
      const price = validPrice(cell);
      if (price !== null) {
        cells[key] = price;
      }
    }
  }
  return {
    usage: input.usage === true,
    base: validPrice(input.base) ?? fallbackBase,
    cells,
    auto: validPrice(input.auto),
    referenceSurcharge: validPrice(input.referenceSurcharge) ?? 0,
  };
}

export function hasPriceMatrix(price: ModelPrice): boolean {
  return !price.usage && Object.keys(price.cells).length > 0;
}

/** 有定价表或按量计费的模型默认不允许“自动”：上游成本可能相差近十倍，无法预先报价 */
export function allowsAuto(price: ModelPrice): boolean {
  return !price.usage && (!hasPriceMatrix(price) || price.auto !== null);
}

/** 模型能接收具体尺寸，因此“不指定尺寸”意味着由上游决定 */
function controlsPixels(capabilities: PublicModelCapabilities): boolean {
  return capabilities.sizeMode === "openai" || capabilities.sizeMode === "pixels";
}

/** 全站唯一的取整规则：不足 1 积分的部分进 1；先消除 0.1 + 0.2 之类的浮点误差 */
export function wholeCredits(value: number): number {
  return Math.max(0, Math.ceil(value - 1e-9));
}

/** 不提供分辨率选择的模型在定价表里只有一列，与实际发送的像素无关 */
function priceTier(capabilities: PublicModelCapabilities, size = "auto", resolution = "auto"): ResolutionTier {
  return capabilities.resolutions.length > 0
    ? billingTier(size, resolution, capabilities)
    : billingTier("auto", "auto", capabilities);
}

/** 所选画质下已定价、可以选择的分辨率档位 */
export function pricedTiers(price: ModelPrice, capabilities: PublicModelCapabilities, quality: string): ResolutionTier[] {
  const byAuto = quality === "" && capabilities.qualities.length > 0; // 画质自动时按 auto 计价，不看格子
  return priceAxes(capabilities).tiers.filter(
    (tier) => !hasPriceMatrix(price) || byAuto || price.cells[priceCellKey(quality, tier)] !== undefined,
  );
}

/** 至少有一个档位已定价的画质 */
export function pricedQualities(price: ModelPrice, capabilities: PublicModelCapabilities): string[] {
  return capabilities.qualities.filter((quality) => pricedTiers(price, capabilities, quality).length > 0);
}

/** 需要管理员留意的定价：不收费、无法报价，或有组合因为没有填写价格而不能选择 */
export function priceNotices(price: ModelPrice, capabilities: PublicModelCapabilities, pricing?: UpstreamPricing | null): string[] {
  if (price.usage) {
    if (!supportsUsagePricing(capabilities, pricing)) {
      return ["缺少用量计价数据，用户无法使用"];
    }
    return capabilities.imageEdit && price.referenceSurcharge === 0 ? ["没有填写参考图预估，图生图可能低于成本"] : [];
  }
  if (!hasPriceMatrix(price)) {
    return price.base === 0 ? ["免费"] : [];
  }
  const { qualities, tiers } = priceAxes(capabilities);
  const cells = qualities.flatMap((quality) => tiers.map((tier) => price.cells[priceCellKey(quality, tier)]));
  const free = cells.filter((cell) => cell === 0).length;
  const blank = cells.filter((cell) => cell === undefined).length;
  return [
    free > 0 ? `${free} 个组合免费` : "",
    price.auto === 0 ? "“自动”免费" : "",
    blank > 0 ? `${blank} 个组合未定价，不可选择` : "",
  ].filter(Boolean);
}

/** 每 1 美元上游成本收多少积分 */
export function creditsPerUsd({ priceMarkup, usdCnyRate }: PriceSettings): number {
  return usdCnyRate * priceMarkup * creditsPerYuan;
}

/** 模型能否按量计费：需要输出公式、单价，并且能指定具体像素 */
export function supportsUsagePricing(capabilities: PublicModelCapabilities, pricing: UpstreamPricing | null | undefined): boolean {
  return controlsPixels(capabilities) && usageRates(pricing, { usdCnyRate: 1, priceMarkup: 1 }) !== null;
}

export function usageRates(pricing: UpstreamPricing | null | undefined, settings: PriceSettings): UsageRates | null {
  if (!pricing?.tokenModel || !pricing.outputImagePerMtok || !pricing.inputTextPerMtok) {
    return null;
  }
  const perToken = creditsPerUsd(settings) / 1_000_000;
  return {
    tokenModel: pricing.tokenModel,
    creditsPerTextToken: pricing.inputTextPerMtok * perToken,
    creditsPerImageToken: pricing.outputImagePerMtok * perToken,
  };
}

/** 单张图片的预计费用；公式没有这个画质时返回 null。输出图片按公式精确计算，文字是上限估计 */
export function usageParts(
  rates: UsageRates,
  image: { quality: string; width: number; height: number; textTokens: number; referenceCredits?: number },
): UsageParts | null {
  const tokens = outputTokens(rates.tokenModel, image.quality, image.width, image.height);
  return tokens === null
    ? null
    : { image: tokens * rates.creditsPerImageToken, text: image.textTokens * rates.creditsPerTextToken, reference: image.referenceCredits ?? 0 };
}

/** 按量计费的预计费用。文字和参考图按每张图片各计一次：一次请求多张时上游如何计入没有公布，多估的部分会退回 */
function quoteUsage(
  price: ModelPrice,
  capabilities: PublicModelCapabilities,
  request: PriceRequest,
  rates: UsageRates | null,
): PriceQuote {
  if (!rates) {
    return { error: "该模型暂时无法报价，请更换模型或联系管理员" };
  }
  if (!request.quality) {
    return { error: "该模型需要选择具体画质" };
  }
  const size = controlsPixels(capabilities) ? resolveModelSize(request.size, capabilities, request.resolution) : null;
  if (!size) {
    return { error: "该模型需要选择具体的画面比例和分辨率" };
  }
  const [width, height] = size.toLowerCase().split("x").map(Number);
  const { quality, referenceCount, textTokens } = request;
  const usage = usageParts(rates, { quality, width, height, textTokens, referenceCredits: referenceCount * price.referenceSurcharge });
  if (!usage) {
    return { error: "该画质暂未开放，请选择其他画质" };
  }
  const perImage = usage.image + usage.text + usage.reference;
  const tier = priceTier(capabilities, request.size, request.resolution);
  return { error: null, perImage, surcharge: 0, total: Math.max(1, wholeCredits(perImage * request.quantity)), tier, usage };
}

/** rates 只在按量计费时需要；缺少时返回错误而不是低估 */
export function quotePrice(
  price: ModelPrice,
  capabilities: PublicModelCapabilities,
  request: PriceRequest,
  rates: UsageRates | null = null,
): PriceQuote {
  if (price.usage) {
    return quoteUsage(price, capabilities, request, rates);
  }
  const tier = priceTier(capabilities, request.size, request.resolution);
  const surcharge = wholeCredits(price.referenceSurcharge * request.referenceCount);
  let perImage = price.base;

  if (hasPriceMatrix(price)) {
    const autoQuality = capabilities.qualities.length > 0 && !request.quality;
    const autoSize =
      controlsPixels(capabilities) && resolveModelSize(request.size, capabilities, request.resolution) === null;
    if (autoQuality || autoSize) {
      if (price.auto === null) {
        return { error: autoQuality ? "该模型需要选择具体画质" : "该模型需要选择具体的画面比例和分辨率" };
      }
      perImage = price.auto;
    } else {
      const cell = price.cells[priceCellKey(request.quality ?? "", tier)];
      if (cell === undefined) {
        return { error: "该画质和分辨率的组合暂未开放，请选择其他组合" };
      }
      perImage = cell;
    }
  }
  perImage = wholeCredits(perImage);
  return { error: null, perImage, surcharge, total: perImage * request.quantity + surcharge, tier, usage: null };
}

/** 上游成本对应的应收积分：成本 × 汇率 × 加价，对整个任务取整一次 */
export function creditsForCost(costUsd: number, rate: number): number {
  return Math.max(1, wholeCredits(costUsd * rate));
}

/**
 * 任务完成时应收的积分。quoted 是实际交付的图片对应的预计费用，也是上限。
 * 不是按量计费，或上游没有给出可信的成本时，收取 quoted。
 */
export function settledCredits(quoted: number, costUsd: number | null, rate: number | null): number {
  return costUsd === null || rate === null ? quoted : Math.min(quoted, creditsForCost(costUsd, rate));
}

export interface GenerationSelection {
  size: ImageSizeOption;
  resolution: string;
  quality: string;
}

/** 把参数收敛到模型支持且可以报价的范围；不允许自动时默认中等画质、最低的已定价档位、方形 */
export function coerceSelection(
  price: ModelPrice,
  capabilities: PublicModelCapabilities,
  selection: { size: string; resolution?: string | null; quality?: string | null },
): GenerationSelection {
  let resolution = coerceResolution(selection.resolution, capabilities);
  let quality = coerceQuality(selection.quality, capabilities);
  let size = coerceSizeOption(selection.size, capabilities);
  const qualities = pricedQualities(price, capabilities);
  if (quality ? !qualities.includes(quality) : !allowsAuto(price)) {
    quality = qualities.includes("medium") ? "medium" : qualities[0] ?? "";
  }
  if ((price.usage || hasPriceMatrix(price)) && capabilities.resolutions.length > 0 && !isCustomResolution(resolution)) {
    const tiers = pricedTiers(price, capabilities, quality);
    const tier = resolution === "auto" ? billingTier(size, "auto", capabilities) : resolution;
    const priced = tiers.some((item) => item === tier);
    if (resolution === "auto" ? !allowsAuto(price) || (size !== "auto" && !priced) : !priced) {
      // 没有任何已定价的档位时，由报价说明原因
      resolution = tiers[0] ?? (resolution === "auto" ? capabilities.resolutions[0] : resolution);
    }
  }
  if (!allowsAuto(price) && size === "auto" && controlsPixels(capabilities) && !isCustomResolution(resolution)) {
    const options = supportedSizeOptions(capabilities, resolution).filter((option) => option !== "auto");
    size = options.includes("ecommerce_main_1_1") ? "ecommerce_main_1_1" : options[0] ?? "auto";
  }
  // 比例要在所选档位下可用
  if (!supportedSizeOptions(capabilities, resolution).includes(size)) {
    size = supportedSizeOptions(capabilities, resolution).find((option) => option !== "auto" || allowsAuto(price)) ?? "auto";
  }
  return { size, resolution, quality };
}

export function usdToCredits(usd: number, rate: number, markup = 1): number {
  return wholeCredits(usd * rate * markup * creditsPerYuan);
}

/** 由成本推算的价格，至少 1 积分：成本为 0 表示未知，不是免费。免费只能由管理员明确填写 */
export function derivedCredits(usd: number, rate: number, markup = 1): number {
  return Math.max(1, usdToCredits(usd, rate, markup));
}

/** 上游在某画质 / 档位下最贵的已公布尺寸的单张成本；公布为 0 视为未知。estimated 表示该档位没有公布价格，按像素从相邻档位推算 */
export function upstreamCost(
  pricing: UpstreamPricing | null | undefined,
  quality: string,
  tier: ResolutionTier,
): { usd: number; estimated: boolean } | null {
  const entries = (pricing?.perImage ?? [])
    .filter((item) => item.quality === quality && item.usd > 0)
    .map((item) => ({ usd: item.usd, tier: tierOfSize(item.size) }))
    .filter((item): item is { usd: number; tier: ResolutionTier } => item.tier !== null);
  const exact = entries.filter((item) => item.tier === tier);
  if (exact.length > 0) {
    return { usd: Math.max(...exact.map((item) => item.usd)), estimated: false };
  }
  if (entries.length === 0) {
    return null;
  }
  const distance = (item: { tier: ResolutionTier }): number =>
    Math.abs(resolutionTiers.indexOf(item.tier) - resolutionTiers.indexOf(tier));
  const nearest = Math.min(...entries.map(distance));
  const scaled = entries
    .filter((item) => distance(item) === nearest)
    .map((item) => (item.usd * tierPixels[tier]) / tierPixels[item.tier]);
  return { usd: Math.max(...scaled), estimated: true };
}

/** 定价表的行（画质）和列（分辨率） */
export function priceAxes(capabilities: PublicModelCapabilities): { qualities: string[]; tiers: ResolutionTier[] } {
  const tiers = capabilities.resolutions.length > 0 ? capabilities.resolutions : [priceTier(capabilities)];
  return { qualities: capabilities.qualities.length > 0 ? capabilities.qualities : [""], tiers };
}

/** 建议价 = 上游成本 × 汇率 × 加价。网关公布了价格时生成定价表并关闭“自动”，成本未知的格子留空；否则按单张成本给统一价 */
export function suggestPrice(
  capabilities: PublicModelCapabilities,
  pricing: UpstreamPricing | null | undefined,
  costPerImage: number,
  settings: PriceSettings,
  referenceSurcharge = 0,
): ModelPrice {
  const convert = (usd: number): number => derivedCredits(usd, settings.usdCnyRate, settings.priceMarkup);
  const { qualities, tiers } = priceAxes(capabilities);
  const cells: Record<string, number> = {};
  for (const quality of qualities) {
    for (const tier of tiers) {
      const cost = upstreamCost(pricing, quality, tier);
      if (cost) {
        cells[priceCellKey(quality, tier)] = convert(cost.usd);
      }
    }
  }
  const values = Object.values(cells);
  return {
    usage: false,
    base: values.length > 0 ? Math.max(...values) : convert(costPerImage),
    cells,
    auto: null,
    referenceSurcharge,
  };
}

export interface ImageUsage {
  input_tokens?: number;
  output_tokens?: number;
  input_tokens_details?: { text_tokens?: number; image_tokens?: number };
  output_tokens_details?: { image_tokens?: number };
}

export interface UsageTokens {
  textIn: number;
  imageIn: number;
  imageOut: number;
}

export function usageTokens(usage: ImageUsage): UsageTokens {
  const imageIn = usage.input_tokens_details?.image_tokens ?? 0;
  return {
    imageIn,
    textIn: usage.input_tokens_details?.text_tokens ?? Math.max(0, (usage.input_tokens ?? 0) - imageIn),
    imageOut: usage.output_tokens_details?.image_tokens ?? usage.output_tokens ?? 0,
  };
}

/** 按 token 单价计算一次请求的成本；缺少必要数据时返回 null */
export function usageCostUsd(usage: ImageUsage | null, pricing: UpstreamPricing): number | null {
  const tokens = usage ? usageTokens(usage) : null;
  if (!tokens?.imageOut || !pricing.outputImagePerMtok) {
    return null;
  }
  return (
    (tokens.imageOut * pricing.outputImagePerMtok +
      tokens.imageIn * (pricing.inputImagePerMtok ?? 0) +
      tokens.textIn * (pricing.inputTextPerMtok ?? 0)) /
    1_000_000
  );
}

/** 实收比上游成本高多少，例如 "+80%"；成本未知时为 null */
export function markupLabel(credits: number, costUsd: number | null, usdCnyRate: number): string | null {
  const cost = (costUsd ?? 0) * usdCnyRate * creditsPerYuan;
  return cost > 0 ? `${credits >= cost ? "+" : ""}${Math.round((credits / cost - 1) * 100)}%` : null;
}

/** 区间两端的提示词 token：没有填写提示词，以及一句话的提示词加默认负面词 */
const rangeTextTokens = { low: 0, high: 80 };

/**
 * 按量计费的模型每张图片的报价区间：用户能选择的画质 × 画面比例 × 分辨率，不含参考图和自定义宽高。
 * 与生成按钮旁的报价使用同一个函数；提示词很长时，最贵的组合可能略高于上限。
 */
export function usageRange(
  price: ModelPrice,
  capabilities: PublicModelCapabilities,
  rates: UsageRates | null,
): { low: number; high: number } | null {
  const resolutions = capabilities.resolutions.length > 0 ? capabilities.resolutions : ["auto"];
  const quotes = resolutions.flatMap((resolution) =>
    supportedSizeOptions(capabilities, resolution)
      .filter((size) => size !== "auto")
      .flatMap((size) =>
        pricedQualities(price, capabilities).flatMap((quality) =>
          [rangeTextTokens.low, rangeTextTokens.high].map((textTokens) =>
            quotePrice(price, capabilities, { size, resolution, quality, quantity: 1, referenceCount: 0, textTokens }, rates),
          ),
        ),
      ),
  );
  const totals = quotes.flatMap((quote) => (quote.error === null ? [quote.total] : []));
  return price.usage && totals.length > 0 ? { low: Math.min(...totals), high: Math.max(...totals) } : null;
}

/** 单张价格；按画质和分辨率定价时为区间。按量计费的模型传入 usageRange 时显示预计区间 */
export function priceRange(price: ModelPrice, unit = "积分", usage: { low: number; high: number } | null = null): string {
  if (price.usage) {
    return usage ? `预计 ${usage.low === usage.high ? usage.low : `${usage.low}–${usage.high}`} ${unit}/张` : "按量计费";
  }
  const values = Object.values(price.cells);
  const [low, high] = values.length > 0 ? [Math.min(...values), Math.max(...values)] : [price.base, price.base];
  return `${low === high ? low : `${low}–${high}`} ${unit}/张`;
}

export function formatYuan(credits: number): string {
  const sign = credits < 0 ? "-" : "";
  return `${sign}¥${(Math.abs(credits) / creditsPerYuan).toFixed(2)}`;
}
