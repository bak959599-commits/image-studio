// 模型能力描述与纯函数工具。前后端共用，因此不能依赖数据库、环境变量或 Node API。
import { imageSizeLabels, normalizeImageSizeOption, ratioForOption, sizeOptions } from "./image-options";
import type { ImageSizeOption } from "./image-options";
import type { GenerationMode } from "./types";

/**
 * openai: 只接受 sizes 列表里的 "宽x高"
 * aspect_ratio: 只接受 sizes 列表里的 "宽:高"
 * pixels: 接受任意 "宽x高"，按 pixels 约束由比例换算
 * ratio: 同样发送 "宽x高"，但供应商只取形状，实际像素由供应商决定
 * none: 不支持尺寸参数
 */
export const sizeModes = ["openai", "aspect_ratio", "pixels", "ratio", "none"] as const;
export type SizeMode = (typeof sizeModes)[number];

export const referenceImageFields = ["image", "image[]"] as const;
export type ReferenceImageField = (typeof referenceImageFields)[number];

export interface PixelSizeRules {
  /** 目标总像素，例如 1024 * 1024 */
  targetPixels: number;
  minEdge: number;
  maxEdge: number;
  multipleOf: number;
  /** 供应商允许的总像素范围，0 表示不限制 */
  minPixels: number;
  maxPixels: number;
  /** 长边与短边之比的上限，0 表示不限制 */
  maxAspectRatio: number;
}

/** 分辨率档位按总像素划分，与画面比例无关 */
export const resolutionTiers = ["1K", "2K", "4K"] as const;
export type ResolutionTier = (typeof resolutionTiers)[number];
export const tierPixels: Record<ResolutionTier, number> = {
  "1K": 1024 * 1024,
  "2K": 2048 * 2048,
  "4K": 3840 * 2160,
};

export interface ModelCapabilities {
  textToImage: boolean;
  imageEdit: boolean;
  maxReferenceImages: number;
  /** 多张参考图时使用的 multipart 字段名（单张始终用 image） */
  referenceImageField: ReferenceImageField;
  sizeMode: SizeMode;
  /** 尺寸写入哪个请求字段，例如 size / aspect_ratio */
  sizeParam: string;
  sizes: string[];
  pixels: PixelSizeRules;
  /** 用户可选的分辨率档位；空数组表示不提供选择 */
  resolutions: ResolutionTier[];
  /** 是否允许用户输入任意 宽x高 */
  customSize: boolean;
  /** 允许的 quality 值；空数组表示不支持该参数 */
  qualities: string[];
  /** 单次请求的最大张数 n；为 1 时不发送 n，超出部分自动拆成多次请求 */
  maxN: number;
  /** 是否把“参考强度 / 风格强度”写进图生图 prompt */
  promptHints: boolean;
  /** 合并进请求体的供应商专用参数，不会下发给普通用户 */
  extraParams: Record<string, unknown>;
}

export type PublicModelCapabilities = Omit<ModelCapabilities, "extraParams">;

/** 由应用自己控制、不允许在 extraParams 里覆盖的字段 */
export const reservedRequestParams = ["model", "prompt", "n", "image", "image[]", "mask", "stream"] as const;

export const maxReferenceImagesLimit = 16;
export const maxImagesPerRequestLimit = 10;

const defaultPixels: PixelSizeRules = { targetPixels: 1024 * 1024, minEdge: 256, maxEdge: 2048, multipleOf: 16, minPixels: 0, maxPixels: 0, maxAspectRatio: 0 };

/** 未知模型的保守默认值：只发 prompt + size */
export const conservativeCapabilities: ModelCapabilities = {
  textToImage: true,
  imageEdit: false,
  maxReferenceImages: 0,
  referenceImageField: "image[]",
  sizeMode: "openai",
  sizeParam: "size",
  sizes: ["1024x1024"],
  pixels: defaultPixels,
  resolutions: ["1K"],
  customSize: false,
  qualities: [],
  maxN: 1,
  promptHints: false,
  extraParams: {},
};

function boundedInt(value: unknown, fallback: number, min: number, max: number): number {
  const parsed = Math.floor(Number(value));
  return Number.isFinite(parsed) ? Math.min(Math.max(parsed, min), max) : fallback;
}

function stringList(value: unknown): string[] | null {
  if (!Array.isArray(value)) {
    return null;
  }
  return Array.from(
    new Set(value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean)),
  );
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** 把数据库 / 表单里的任意输入整理成完整合法的能力对象，缺失字段用保守默认值补齐 */
export function normalizeCapabilities(value: unknown): ModelCapabilities {
  const input = isPlainObject(value) ? value : {};
  const base = conservativeCapabilities;
  const sizeMode = sizeModes.includes(input.sizeMode as SizeMode) ? (input.sizeMode as SizeMode) : base.sizeMode;
  const imageEdit = typeof input.imageEdit === "boolean" ? input.imageEdit : base.imageEdit;
  const sizes = (stringList(input.sizes) ?? base.sizes).filter((size) => parseSizeRatio(size) !== null);
  const pixels = isPlainObject(input.pixels) ? input.pixels : {};
  const minEdge = boundedInt(pixels.minEdge, defaultPixels.minEdge, 64, 8192);
  const extraParams = isPlainObject(input.extraParams) ? { ...input.extraParams } : {};
  for (const key of reservedRequestParams) {
    delete extraParams[key];
  }

  const normalizedPixels: PixelSizeRules = {
    targetPixels: boundedInt(pixels.targetPixels, defaultPixels.targetPixels, 65_536, 67_108_864),
    minEdge,
    maxEdge: boundedInt(pixels.maxEdge, defaultPixels.maxEdge, minEdge, 8192),
    multipleOf: boundedInt(pixels.multipleOf, defaultPixels.multipleOf, 1, 256),
    minPixels: boundedInt(pixels.minPixels ?? 0, 0, 0, 67_108_864),
    maxPixels: boundedInt(pixels.maxPixels ?? 0, 0, 0, 67_108_864),
    maxAspectRatio: Math.max(0, Number(pixels.maxAspectRatio) || 0),
  };
  const sizeRules = { sizeMode, sizes, pixels: normalizedPixels };
  const feasible = resolutionTiers.filter((tier) => supportsTier(tier, sizeRules));
  const requestedTiers = stringList(input.resolutions);

  return {
    textToImage: typeof input.textToImage === "boolean" ? input.textToImage : base.textToImage,
    imageEdit,
    maxReferenceImages: imageEdit ? boundedInt(input.maxReferenceImages, 1, 1, maxReferenceImagesLimit) : 0,
    referenceImageField: input.referenceImageField === "image" ? "image" : "image[]",
    sizeMode,
    sizeParam:
      typeof input.sizeParam === "string" && input.sizeParam.trim()
        ? input.sizeParam.trim()
        : sizeMode === "aspect_ratio"
        ? "aspect_ratio"
        : "size",
    sizes,
    pixels: normalizedPixels,
    // 旧数据没有这两个字段：档位按尺寸规则推导（不低于模型原来的默认像素），自由像素模型允许自定义。
    resolutions: requestedTiers
      ? feasible.filter((tier) => requestedTiers.includes(tier))
      : feasible.filter((tier) => sizeMode !== "pixels" || tierPixels[tier] >= normalizedPixels.targetPixels * 0.9),
    customSize: sizeMode === "pixels" && (typeof input.customSize === "boolean" ? input.customSize : true),
    qualities: stringList(input.qualities) ?? [],
    maxN: boundedInt(input.maxN, base.maxN, 1, maxImagesPerRequestLimit),
    promptHints: input.promptHints === true,
    extraParams,
  };
}

/** 尺寸规则是否允许输出某个档位 */
function supportsTier(tier: ResolutionTier, rules: Pick<ModelCapabilities, "sizeMode" | "sizes" | "pixels">): boolean {
  if (rules.sizeMode === "openai") {
    return rules.sizes.some((size) => tierOfSize(size) === tier);
  }
  if (rules.sizeMode !== "pixels") {
    return false;
  }
  const { maxEdge, maxPixels, minPixels } = rules.pixels;
  const limit = Math.min(maxEdge * maxEdge, maxPixels || Number.POSITIVE_INFINITY);
  return tierPixels[tier] * 0.95 <= limit && tierPixels[tier] * 1.5 >= minPixels;
}

/** 每个档位的像素上限；4K 只受模型自身限制 */
const tierPixelLimits: Record<ResolutionTier, number> = {
  "1K": 1_600_000,
  "2K": 4_200_000,
  "4K": Number.POSITIVE_INFINITY,
};

/** 1536x1024 属于 1K，2560x1440 和 2048x2048 属于 2K */
export function tierOfPixels(pixels: number): ResolutionTier {
  return resolutionTiers.find((tier) => pixels <= tierPixelLimits[tier]) ?? "4K";
}

function parsePixels(size: string): { width: number; height: number } | null {
  const match = size.match(/^(\d{2,5})x(\d{2,5})$/i);
  return match ? { width: Number(match[1]), height: Number(match[2]) } : null;
}

export function tierOfSize(size: string): ResolutionTier | null {
  const parsed = parsePixels(size);
  return parsed ? tierOfPixels(parsed.width * parsed.height) : null;
}

export function isResolutionTier(value: string): value is ResolutionTier {
  return (resolutionTiers as readonly string[]).includes(value);
}

/** resolution 的取值：auto、档位、或 "宽x高" */
export function isCustomResolution(value: string): boolean {
  return parsePixels(value) !== null;
}

/** 自定义尺寸不合规时返回原因 */
export function customSizeError(value: string, capabilities: PublicModelCapabilities): string | null {
  const parsed = parsePixels(value);
  if (!parsed) {
    return "请填写宽和高（像素）";
  }
  if (!capabilities.customSize) {
    return "当前模型不支持自定义尺寸";
  }
  return pixelRuleError(parsed, capabilities.pixels);
}

function pixelRuleError({ width, height }: { width: number; height: number }, rules: PixelSizeRules): string | null {
  const { maxAspectRatio, maxEdge, maxPixels, minEdge, minPixels, multipleOf } = rules;
  if (width % multipleOf !== 0 || height % multipleOf !== 0) {
    return `宽和高必须是 ${multipleOf} 的倍数`;
  }
  if (Math.min(width, height) < minEdge || Math.max(width, height) > maxEdge) {
    return `每条边必须在 ${minEdge} 到 ${maxEdge} 像素之间`;
  }
  if (width * height < minPixels || (maxPixels > 0 && width * height > maxPixels)) {
    return `总像素必须在 ${minPixels.toLocaleString("en-US")} 到 ${maxPixels > 0 ? maxPixels.toLocaleString("en-US") : "不限"} 之间`;
  }
  if (maxAspectRatio > 0 && Math.max(width, height) / Math.min(width, height) > maxAspectRatio) {
    return `长边与短边之比不能超过 ${maxAspectRatio}:1`;
  }
  return null;
}

export function toPublicCapabilities(capabilities: ModelCapabilities): PublicModelCapabilities {
  const { extraParams: _private, ...rest } = capabilities;
  void _private;
  return rest;
}

/** 解析 "1024x1536" 或 "2:3"，返回宽高比；不合法时返回 null */
export function parseSizeRatio(size: string): number | null {
  const match = size.match(/^(\d+(?:\.\d+)?)\s*[x:*]\s*(\d+(?:\.\d+)?)$/i);
  if (!match) {
    return null;
  }
  const width = Number(match[1]);
  const height = Number(match[2]);
  return width > 0 && height > 0 ? width / height : null;
}

function optionRatio(option: ImageSizeOption): number | null {
  const { width, height } = ratioForOption(option);
  return width > 0 && height > 0 ? width / height : null;
}

function orientation(ratio: number): -1 | 0 | 1 {
  if (Math.abs(Math.log(ratio)) < 0.02) {
    return 0;
  }
  return ratio > 1 ? 1 : -1;
}

/**
 * 在保持形状的前提下换算像素：先求理想边长，再在相邻的倍数里挑比例最接近、且总像素在允许范围内的组合。
 */
function pixelSizeForRatio(requestedRatio: number, rules: PixelSizeRules): string {
  const { maxAspectRatio, minPixels, maxPixels, multipleOf } = rules;
  const ratio =
    maxAspectRatio > 0 ? Math.min(Math.max(requestedRatio, 1 / maxAspectRatio), maxAspectRatio) : requestedRatio;
  const minEdge = Math.ceil(rules.minEdge / multipleOf) * multipleOf;
  const maxEdge = Math.max(minEdge, Math.floor(rules.maxEdge / multipleOf) * multipleOf);
  const wanted = Math.max(rules.targetPixels, minPixels);
  const target = maxPixels > 0 ? Math.min(wanted, maxPixels) : wanted;

  let width = Math.sqrt(target * ratio);
  let height = width / ratio;
  const overflow = Math.max(width, height) / maxEdge;
  if (overflow > 1) {
    width /= overflow;
    height /= overflow;
  }

  const neighbours = (value: number): number[] =>
    [Math.floor(value / multipleOf), Math.ceil(value / multipleOf)].map((count) =>
      Math.min(Math.max(count * multipleOf, minEdge), maxEdge),
    );
  const candidates = neighbours(width).flatMap((w) => neighbours(height).map((h) => ({ w, h })));
  const allowed = candidates.filter(({ w, h }) => w * h >= minPixels && (maxPixels === 0 || w * h <= maxPixels));
  const shapeError = ({ w, h }: { w: number; h: number }): number => Math.abs(Math.log(w / h / ratio));
  const best = (allowed.length > 0 ? allowed : candidates).reduce((left, right) =>
    shapeError(right) < shapeError(left) ? right : left,
  );
  return `${best.w}x${best.h}`;
}

/**
 * 把应用内的尺寸预设映射为模型接受的值。
 * 返回 null 表示不发送尺寸参数（auto / 模型不支持 / 没有同方向的可用尺寸）。
 */
export function resolveModelSize(
  value: string,
  capabilities: PublicModelCapabilities,
  resolution = "auto",
): string | null {
  if (isCustomResolution(resolution)) {
    return customSizeError(resolution, capabilities) === null ? resolution : null;
  }
  const tier = isResolutionTier(resolution) ? resolution : null;
  // 指定了档位但没有指定比例时，必须给出具体尺寸，按方形处理。
  const ratio = optionRatio(normalizeImageSizeOption(value)) ?? (tier ? 1 : null);
  if (ratio === null || capabilities.sizeMode === "none") {
    return null;
  }
  if (tier && !capabilities.resolutions.includes(tier)) {
    return null;
  }
  if (capabilities.sizeMode === "pixels" || capabilities.sizeMode === "ratio") {
    if (!tier) {
      return pixelSizeForRatio(ratio, capabilities.pixels);
    }
    // 取整后也不能越过档位上限，否则会按更贵的档位计价
    const maxPixels = Math.min(capabilities.pixels.maxPixels || Number.POSITIVE_INFINITY, tierPixelLimits[tier]);
    return pixelSizeForRatio(ratio, {
      ...capabilities.pixels,
      targetPixels: tierPixels[tier],
      maxPixels: Number.isFinite(maxPixels) ? maxPixels : 0,
    });
  }

  const allCandidates = capabilities.sizes
    .map((size) => ({ size, ratio: parseSizeRatio(size) }))
    .filter((item): item is { size: string; ratio: number } => item.ratio !== null)
    .filter((item) => orientation(item.ratio) === orientation(ratio));
  const tierIndex = (size: string): number => resolutionTiers.indexOf(tierOfSize(size) ?? "1K");
  // 没有指定档位时使用可用的最低档，避免不经意选到更贵的尺寸。
  const wantedTier = tier ? resolutionTiers.indexOf(tier) : Math.min(...allCandidates.map((item) => tierIndex(item.size)));
  const candidates = allCandidates.filter((item) => tierIndex(item.size) === wantedTier);
  if (candidates.length === 0) {
    return null;
  }
  const distance = (candidate: number): number => Math.abs(Math.log(candidate / ratio));
  return candidates.reduce((best, item) => (distance(item.ratio) < distance(best.ratio) ? item : best)).size;
}

/**
 * 排队期间模型能力可能被修改：创建任务时确定的尺寸现在是否仍然可用。
 * option 和 resolution 是用户当时的选择。
 */
export function stillAcceptsSize(
  size: string,
  capabilities: PublicModelCapabilities,
  option: string,
  resolution: string,
): boolean {
  if (resolveModelSize(option, capabilities, resolution) === size) {
    return true;
  }
  if (isResolutionTier(resolution) && !capabilities.resolutions.includes(resolution)) {
    return false;
  }
  if (capabilities.sizeMode === "pixels" || capabilities.sizeMode === "ratio") {
    const parsed = parsePixels(size);
    return parsed !== null && !isCustomResolution(resolution) && pixelRuleError(parsed, capabilities.pixels) === null;
  }
  return capabilities.sizeMode !== "none" && capabilities.sizes.includes(size);
}

export function supportedSizeOptions(capabilities: PublicModelCapabilities, resolution = "auto"): ImageSizeOption[] {
  const tier = isCustomResolution(resolution) ? "auto" : resolution;
  return sizeOptions.filter((option) => option === "auto" || resolveModelSize(option, capabilities, tier) !== null);
}

export function coerceResolution(value: string | null | undefined, capabilities: PublicModelCapabilities): string {
  if (!value) {
    return "auto";
  }
  const usable = isCustomResolution(value)
    ? customSizeError(value, capabilities) === null
    : isResolutionTier(value) && capabilities.resolutions.includes(value);
  return usable ? value : "auto";
}

/** 计价使用的档位：按实际请求的像素归档；不发送尺寸时按模型的最低档 */
export function billingTier(size: string, resolution: string, capabilities: PublicModelCapabilities): ResolutionTier {
  const requested = resolveModelSize(size, capabilities, resolution);
  return (requested ? tierOfSize(requested) : null) ?? capabilities.resolutions[0] ?? "1K";
}

/** 当前模型不支持所选尺寸时回退到“不限制” */
export function coerceSizeOption(value: string, capabilities: PublicModelCapabilities): ImageSizeOption {
  const option = normalizeImageSizeOption(value);
  return supportedSizeOptions(capabilities).includes(option) ? option : "auto";
}

export function coerceQuality(value: string | null | undefined, capabilities: PublicModelCapabilities): string {
  return value && capabilities.qualities.includes(value) ? value : "";
}

/** 选择某个比例和档位后实际请求的像素，例如 "1024×1536"；不发送具体像素时返回 null */
export function sizeOptionPixels(option: ImageSizeOption, capabilities: PublicModelCapabilities, resolution = "auto"): string | null {
  // ratio 模式下发送的像素只表示形状，显示出来会误导。
  if (capabilities.sizeMode === "ratio" || isCustomResolution(resolution)) {
    return null;
  }
  const actual = resolveModelSize(option, capabilities, resolution);
  return actual && /^\d+x\d+$/.test(actual) ? actual.replace("x", "×") : null;
}

/** 模型不接收尺寸时隐藏尺寸控件 */
export function showsSizeControl(capabilities: PublicModelCapabilities | null): boolean {
  return capabilities === null || capabilities.sizeMode !== "none";
}

export function supportsMode(mode: GenerationMode, capabilities: PublicModelCapabilities): boolean {
  return mode === "text_to_image" ? capabilities.textToImage : capabilities.imageEdit;
}

/** 校验一次生成请求是否落在模型能力范围内；返回错误文案或 null */
export function validateModelRequest(
  displayName: string,
  capabilities: PublicModelCapabilities,
  request: { mode: GenerationMode; size: string; resolution?: string; quality: string | null; referenceCount: number },
): string | null {
  if (!supportsMode(request.mode, capabilities)) {
    return request.mode === "text_to_image"
      ? `模型「${displayName}」只支持图生图，请先添加参考图`
      : `模型「${displayName}」不支持图生图，请更换模型`;
  }
  if (request.mode !== "text_to_image" && request.referenceCount > capabilities.maxReferenceImages) {
    return `模型「${displayName}」最多支持 ${capabilities.maxReferenceImages} 张参考图，当前为 ${request.referenceCount} 张`;
  }
  const size = normalizeImageSizeOption(request.size);
  const resolution = request.resolution ?? "auto";
  if (isCustomResolution(resolution)) {
    const problem = customSizeError(resolution, capabilities);
    if (problem) {
      return `模型「${displayName}」不支持尺寸 ${resolution}：${problem}`;
    }
  } else if (resolution !== "auto" && coerceResolution(resolution, capabilities) !== resolution) {
    return `模型「${displayName}」不支持分辨率「${resolution}」`;
  }
  if (!supportedSizeOptions(capabilities, resolution).includes(size)) {
    return `模型「${displayName}」不支持尺寸「${imageSizeLabels[size]}」`;
  }
  if (request.quality && !capabilities.qualities.includes(request.quality)) {
    return `模型「${displayName}」不支持画质「${request.quality}」`;
  }
  return null;
}
