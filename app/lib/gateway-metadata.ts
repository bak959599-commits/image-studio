// 网关（LiteLLM）在 GET /model/info 里发布的模型元数据：解析，以及合并进模型能力。纯函数。
import { isPlainObject, normalizeCapabilities, parseSizeRatio } from "./model-capabilities";
import type { UpstreamPricing } from "./pricing";
import { parseTokenModel } from "./token-model";
import type { ModelCapabilities, PixelSizeRules } from "./model-capabilities";

/** 与网关约定的尺寸规则，见 GatewayModelMetadata.sizeMode */
export const gatewaySizeModes = ["pixels", "ratio", "list", "ignored", "upstream"] as const;
export type GatewaySizeMode = (typeof gatewaySizeModes)[number];

/** null 都表示网关没有说明，此时沿用内置预设 */
export interface GatewayModelMetadata {
  mode: string | null;
  provider: string | null;
  providerLabel: string | null;
  edit: boolean | null;
  /**
   * pixels: 宽x高原样生效；ratio: 只看形状；list: 只接受 sizes 里的值；
   * ignored: 供应商不接收尺寸；upstream: 取决于中转上游，网关不清楚
   */
  sizeMode: GatewaySizeMode | null;
  sizes: string[];
  minPixels: number | null;
  maxPixels: number | null;
  maxSide: number | null;
  sideMultiple: number | null;
  maxAspectRatio: number | null;
  qualities: string[] | null;
  maxReferenceImages: number | null;
  pricing: UpstreamPricing | null;
  retires: string | null;
}

export interface GatewayModel {
  name: string;
  metadata: GatewayModelMetadata;
}

function optionalText(value: unknown, maxLength: number): string | null {
  return typeof value === "string" && value.trim() ? value.trim().slice(0, maxLength) : null;
}

function optionalPixels(value: unknown): number | null {
  const parsed = Math.floor(Number(value));
  return value !== null && value !== undefined && Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function optionalRate(value: unknown): number | null {
  const parsed = typeof value === "number" || typeof value === "string" ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

function parsePricing(value: unknown): UpstreamPricing | null {
  // 只支持约定的美元报价；其他币种宁可不显示，也不要按错误的汇率换算。
  if (!isPlainObject(value) || (value.currency !== undefined && value.currency !== "USD")) {
    return null;
  }
  const perImage = (Array.isArray(value.per_image) ? value.per_image : []).flatMap((item: unknown) => {
    const usd = isPlainObject(item) ? optionalRate(item.usd) : null;
    if (!isPlainObject(item) || usd === null || typeof item.size !== "string") {
      return [];
    }
    return [{ quality: typeof item.quality === "string" ? item.quality : "", size: item.size, usd }];
  });
  const tokenModel = parseTokenModel(value.token_model);
  const pricing: UpstreamPricing = {
    inputTextPerMtok: optionalRate(value.input_text_per_mtok),
    inputImagePerMtok: optionalRate(value.input_image_per_mtok),
    outputImagePerMtok: optionalRate(value.output_image_per_mtok),
    perImage: perImage.slice(0, 200),
    ...(tokenModel ? { tokenModel } : {}),
  };
  return perImage.length > 0 || pricing.outputImagePerMtok !== null ? pricing : null;
}

/** "auto" 表示不指定，由界面单独处理 */
function parseQualities(value: unknown): string[] | null {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === "string" && item !== "" && item !== "auto").slice(0, 12)
    : null;
}

export function parseGatewayMetadata(value: unknown): GatewayModelMetadata {
  const info = isPlainObject(value) ? value : {};
  return {
    mode: optionalText(info.mode, 40),
    provider: optionalText(info.provider, 40),
    providerLabel: optionalText(info.provider_label, 40),
    edit: typeof info.edit === "boolean" ? info.edit : null,
    sizeMode: gatewaySizeModes.includes(info.size_mode as GatewaySizeMode) ? (info.size_mode as GatewaySizeMode) : null,
    sizes: Array.isArray(info.sizes) ? info.sizes.filter((size): size is string => typeof size === "string").slice(0, 40) : [],
    minPixels: optionalPixels(info.min_pixels),
    maxPixels: optionalPixels(info.max_pixels),
    maxSide: optionalPixels(info.max_side),
    sideMultiple: optionalPixels(info.side_multiple),
    maxAspectRatio: optionalRate(info.max_aspect_ratio),
    qualities: parseQualities(info.qualities),
    maxReferenceImages: optionalPixels(info.max_reference_images),
    pricing: parsePricing(info.pricing),
    retires: optionalText(info.retires, 40),
  };
}

/** 返回 null 表示响应不是 LiteLLM /model/info 的结构，调用方应退回 /v1/models */
export function parseModelInfo(payload: unknown): GatewayModel[] | null {
  const data = isPlainObject(payload) ? payload.data : null;
  if (!Array.isArray(data)) {
    return null;
  }
  // 同一别名可能对应多个部署（负载均衡），取第一个；含 * 的是通配路由，不是具体模型。
  const models = new Map<string, GatewayModel>();
  for (const item of data) {
    const name = isPlainObject(item) ? optionalText(item.model_name, 200) : null;
    if (name && !name.includes("*") && !models.has(name)) {
      models.set(name, { name, metadata: parseGatewayMetadata((item as Record<string, unknown>).model_info) });
    }
  }
  return models.size > 0 ? [...models.values()].sort((left, right) => left.name.localeCompare(right.name)) : null;
}

const defaultGatewayPixels: PixelSizeRules = {
  targetPixels: 1024 * 1024,
  minEdge: 256,
  maxEdge: 4096,
  multipleOf: 16,
  minPixels: 0,
  maxPixels: 0,
  maxAspectRatio: 0,
};

function usesPixelRules(capabilities: ModelCapabilities): boolean {
  return capabilities.sizeMode === "pixels" || capabilities.sizeMode === "ratio";
}

function sizeRules(base: ModelCapabilities, preset: ModelCapabilities, metadata: GatewayModelMetadata): Partial<ModelCapabilities> {
  switch (metadata.sizeMode) {
    case "ignored":
      return { sizeMode: "none" };
    case "list": {
      const sizes = metadata.sizes.filter((size) => parseSizeRatio(size) !== null);
      // 列表里没有可换算比例的值（例如只有 "auto"、"2K"）时，不发送尺寸比发送错误的值安全。
      return sizes.length > 0 ? { sizeMode: "openai", sizeParam: "size", sizes } : { sizeMode: "none" };
    }
    case "pixels":
    case "ratio": {
      const source = usesPixelRules(base) ? base : usesPixelRules(preset) ? preset : null;
      const rules = source?.pixels ?? defaultGatewayPixels;
      const minPixels = metadata.minPixels ?? 0;
      const maxPixels = metadata.maxPixels ?? 0;
      const target = Math.max(rules.targetPixels, minPixels);
      const multipleOf = metadata.sideMultiple ?? rules.multipleOf;
      return {
        sizeMode: metadata.sizeMode,
        sizeParam: "size",
        pixels: {
          ...rules,
          targetPixels: maxPixels > 0 ? Math.min(target, maxPixels) : target,
          // 最窄的内置比例约 1:2.35，边长上限必须容得下 min_pixels。
          maxEdge: metadata.maxSide ?? Math.max(rules.maxEdge, Math.ceil(Math.sqrt(minPixels * 2.5) / multipleOf) * multipleOf),
          multipleOf,
          maxAspectRatio: metadata.maxAspectRatio ?? 0,
          minPixels,
          maxPixels,
        },
      };
    }
    default:
      return {};
  }
}

/**
 * 用网关元数据覆盖它能说明的能力（图生图、尺寸规则），其余字段保持 base 不变。
 * 首次导入时 base 就是预设；刷新已有模型时 base 是管理员当前的配置。
 */
export function applyGatewayMetadata(
  base: ModelCapabilities,
  preset: ModelCapabilities,
  metadata: GatewayModelMetadata,
): ModelCapabilities {
  const imageEdit = metadata.edit ?? base.imageEdit;
  const rules = sizeRules(base, preset, metadata);
  const next = normalizeCapabilities({
    ...base,
    imageEdit,
    maxReferenceImages: imageEdit
      ? metadata.maxReferenceImages ?? (base.maxReferenceImages || preset.maxReferenceImages || 1)
      : 0,
    qualities: metadata.qualities ?? base.qualities,
    // 预设认为“只能改图”，但网关说不支持改图时，至少保留文生图。
    textToImage: base.textToImage || !imageEdit,
    ...rules,
    // 尺寸规则变了就重新推导可选档位
    ...(Object.keys(rules).length > 0 ? { resolutions: undefined, customSize: undefined } : {}),
  });
  const sameSizeRules = (["sizeMode", "sizes", "pixels"] as const).every(
    (key) => JSON.stringify(next[key]) === JSON.stringify(base[key]),
  );
  // 规则没变时保留管理员对档位的取舍
  return sameSizeRules ? { ...next, resolutions: base.resolutions, customSize: base.customSize } : next;
}

interface GatewayDerivedFields {
  vendor: string;
  retires: string | null;
  pricing: UpstreamPricing | null;
  capabilities: ModelCapabilities;
}

/** 刷新会改动哪些内容，用于在后台展示 */
export function describeGatewayChanges(
  current: GatewayDerivedFields,
  next: GatewayDerivedFields,
): string[] {
  const differs = (...keys: Array<keyof ModelCapabilities>): boolean =>
    keys.some((key) => JSON.stringify(current.capabilities[key]) !== JSON.stringify(next.capabilities[key]));
  return [
    current.vendor !== next.vendor ? "厂商" : "",
    differs("imageEdit", "textToImage", "maxReferenceImages") ? "图生图" : "",
    differs("sizeMode", "sizeParam", "sizes", "pixels", "resolutions", "customSize") ? "尺寸规则" : "",
    differs("qualities") ? "画质" : "",
    JSON.stringify(current.pricing) !== JSON.stringify(next.pricing) ? "上游价格" : "",
    current.retires !== next.retires ? "下线日期" : "",
  ].filter(Boolean);
}
