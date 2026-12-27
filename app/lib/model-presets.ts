// 内置模型能力预设。
//
// 如何扩展：在 modelPresets 里新增一项即可。匹配规则：
//   - 去掉供应商前缀也能命中（例如 "openai/gpt-image-1"），大小写不敏感；
//   - 数组顺序即优先级，更具体的家族要放在更宽泛的家族前面；
//   - capabilities 只写与 conservativeCapabilities 不同的字段。
//
// 尺寸统一用 OpenAI Images API 的 size="宽x高" 表达：LiteLLM 会把它换算成各供应商的原生参数
// （如 Gemini 的 aspectRatio、FLUX 的 width/height）。直连渠道若需要别的字段名，可在后台改 sizeParam。
//
// 预设只在导入或手动套用时生效，之后以管理员在后台保存的配置为准。
import { conservativeCapabilities, normalizeCapabilities } from "./model-capabilities";
import type { ModelCapabilities, PixelSizeRules } from "./model-capabilities";

export interface ModelPreset {
  id: string;
  label: string;
  vendor: string;
  description: string;
  pattern: RegExp;
  capabilities: Partial<ModelCapabilities>;
  /** 仅显示给管理员的配置提示 */
  hint?: string;
}

const megapixel = 1024 * 1024;

function pixelRules(rules: Omit<PixelSizeRules, "minPixels" | "maxPixels" | "maxAspectRatio">): PixelSizeRules {
  return { ...rules, minPixels: 0, maxPixels: 0, maxAspectRatio: 0 };
}

/** GPT Image 2 及以后：任意 16 的倍数，最长边 3840，长宽比不超过 3:1 */
const flexibleGptImageSizes: Partial<ModelCapabilities> = {
  sizeMode: "pixels",
  pixels: {
    targetPixels: megapixel,
    minEdge: 256,
    maxEdge: 3840,
    multipleOf: 16,
    minPixels: 655_360,
    maxPixels: 8_294_400,
    maxAspectRatio: 3,
  },
};

export const modelPresets: ModelPreset[] = [
  // ---------- OpenAI ----------
  {
    id: "gpt-image-2.5",
    label: "OpenAI GPT Image 2.5+",
    vendor: "OpenAI",
    description: "指令理解和文字渲染能力强，支持多图参考编辑，最高 4K。",
    pattern: /gpt-image-(?:2\.[5-9]|[3-9])/i,
    capabilities: {
      imageEdit: true,
      maxReferenceImages: 16,
      ...flexibleGptImageSizes,
      qualities: ["low", "medium", "high", "xhigh", "max"],
      maxN: 4,
      promptHints: true,
    },
    hint: "超过 2560x1440 的分辨率对 2.5 系列属于实验特性。中转渠道不一定支持全部尺寸和画质，请按实际情况勾选。",
  },
  {
    id: "gpt-image-2",
    label: "OpenAI GPT Image 2",
    vendor: "OpenAI",
    description: "指令理解和文字渲染能力强，支持多图参考编辑，最高 4K。",
    pattern: /gpt-image-2/i,
    capabilities: {
      imageEdit: true,
      maxReferenceImages: 16,
      ...flexibleGptImageSizes,
      qualities: ["low", "medium", "high"],
      maxN: 4,
      promptHints: true,
    },
    hint: "中转渠道不一定支持全部尺寸，请按实际情况勾选分辨率。",
  },
  {
    id: "gpt-image",
    label: "OpenAI GPT Image",
    vendor: "OpenAI",
    description: "指令理解和文字渲染能力强，支持多图参考编辑。",
    pattern: /gpt-image|chatgpt-image/i,
    capabilities: {
      imageEdit: true,
      maxReferenceImages: 16,
      sizes: ["1024x1024", "1536x1024", "1024x1536"],
      qualities: ["low", "medium", "high"],
      maxN: 4,
      promptHints: true,
    },
    hint: "可在附加参数里设置 background、output_format、moderation 等 GPT Image 专用字段。",
  },
  {
    id: "dall-e-3",
    label: "DALL·E 3",
    vendor: "OpenAI",
    description: "OpenAI 上一代文生图模型。",
    pattern: /dall-?e-?3/i,
    capabilities: { sizes: ["1024x1024", "1792x1024", "1024x1792"], qualities: ["standard", "hd"] },
  },

  // ---------- Google ----------
  {
    id: "gemini-image",
    label: "Gemini Image / Nano Banana",
    vendor: "Google",
    description: "擅长多图融合、角色一致性和对话式改图。",
    pattern: /gemini.*image|nano-?banana/i,
    capabilities: {
      imageEdit: true,
      maxReferenceImages: 3,
      sizes: [
        "1024x1024", "848x1264", "1264x848", "896x1200", "1200x896",
        "928x1152", "1152x928", "768x1376", "1376x768", "1584x672",
      ],
      promptHints: true,
    },
    hint: "尺寸为 Gemini 官方 1K 规格表，网关会换算为宽高比。Pro 版本支持更多参考图，可自行调高上限。",
  },
  {
    id: "imagen",
    label: "Imagen",
    vendor: "Google",
    description: "Google 写实风格文生图模型。",
    pattern: /imagen-?\d/i,
    capabilities: { sizes: ["1024x1024", "1408x768", "768x1408", "1280x896", "896x1280"], maxN: 4 },
  },

  // ---------- Black Forest Labs ----------
  {
    id: "flux-kontext",
    label: "FLUX Kontext",
    vendor: "Black Forest Labs",
    description: "以改图为主的 FLUX 模型，局部修改时保持主体一致。",
    pattern: /flux.*kontext/i,
    capabilities: {
      imageEdit: true,
      maxReferenceImages: 1,
      sizeMode: "aspect_ratio",
      sizeParam: "aspect_ratio",
      sizes: ["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "9:21", "21:9"],
    },
  },
  {
    id: "flux-2",
    label: "FLUX.2",
    vendor: "Black Forest Labs",
    description: "新一代 FLUX，画质细腻，支持多图参考。",
    pattern: /flux[-_.]?2(?!\d)/i,
    capabilities: {
      imageEdit: true,
      maxReferenceImages: 4,
      sizeMode: "pixels",
      pixels: pixelRules({ targetPixels: megapixel, minEdge: 256, maxEdge: 2048, multipleOf: 16 }),
    },
  },
  {
    id: "flux",
    label: "FLUX.1",
    vendor: "Black Forest Labs",
    description: "写实质感出色的文生图模型。",
    pattern: /flux/i,
    capabilities: {
      sizeMode: "pixels",
      pixels: pixelRules({ targetPixels: megapixel, minEdge: 256, maxEdge: 1440, multipleOf: 32 }),
    },
  },

  // ---------- 字节跳动 ----------
  {
    id: "seededit",
    label: "SeedEdit",
    vendor: "字节跳动",
    description: "豆包图像编辑模型，只支持图生图。",
    pattern: /seededit/i,
    capabilities: { textToImage: false, imageEdit: true, maxReferenceImages: 1, sizeMode: "none" },
  },
  {
    id: "seedream-3",
    label: "Seedream 3 / 豆包文生图",
    vendor: "字节跳动",
    description: "中文理解好、速度快的文生图模型。",
    pattern: /seedream[-_.]?3/i,
    capabilities: {
      sizeMode: "pixels",
      pixels: pixelRules({ targetPixels: megapixel, minEdge: 512, maxEdge: 2048, multipleOf: 16 }),
    },
    hint: "方舟默认会添加水印，可用附加参数 watermark 控制。",
  },
  {
    id: "seedream",
    label: "Seedream 4+ / 豆包图像",
    vendor: "字节跳动",
    description: "中文理解和高分辨率输出见长，支持多图参考。",
    pattern: /seedream|doubao.*image/i,
    capabilities: {
      imageEdit: true,
      maxReferenceImages: 10,
      sizeMode: "pixels",
      pixels: pixelRules({ targetPixels: 4 * megapixel, minEdge: 1024, maxEdge: 4096, multipleOf: 16 }),
    },
    hint: "4.5 及以上版本要求总像素不低于约 369 万，因此默认按 2K 输出。方舟默认会添加水印，可用附加参数 watermark 控制。",
  },

  // ---------- 阿里 ----------
  {
    id: "qwen-image-edit",
    label: "Qwen-Image-Edit",
    vendor: "阿里通义",
    description: "通义改图模型，只支持图生图。",
    pattern: /qwen-?image-?edit/i,
    capabilities: { textToImage: false, imageEdit: true, maxReferenceImages: 3, sizeMode: "none" },
  },
  {
    id: "qwen-image",
    label: "Qwen-Image",
    vendor: "阿里通义",
    description: "中文文字渲染能力突出的文生图模型。",
    pattern: /qwen-?image|z-image/i,
    capabilities: { sizes: ["1328x1328", "1664x928", "928x1664", "1472x1104", "1104x1472"] },
    hint: "如果使用的版本同时支持编辑，可在能力里打开图生图。",
  },
  {
    id: "wan-image",
    label: "通义万相图像",
    vendor: "阿里通义",
    description: "通义万相文生图模型。",
    // 只匹配图像模型，避免把 wan 的视频模型（t2v / i2v）识别进来
    pattern: /wanx?[-_.\d]*.*(?:t2i|image)|wanx-v1/i,
    capabilities: {
      sizeMode: "pixels",
      pixels: pixelRules({ targetPixels: 1280 * 1280, minEdge: 512, maxEdge: 1440, multipleOf: 16 }),
      maxN: 4,
    },
  },

  // ---------- xAI ----------
  {
    id: "grok-2-image",
    label: "Grok 2 Image",
    vendor: "xAI",
    description: "Grok 文生图模型，不支持指定尺寸。",
    pattern: /grok-2-image/i,
    capabilities: { sizeMode: "none", maxN: 4 },
  },
  {
    id: "grok-image",
    label: "Grok Imagine",
    vendor: "xAI",
    description: "xAI 文生图模型，风格自由。",
    pattern: /grok.*(?:image|imagine)(?!.*video)/i,
    capabilities: {
      sizeMode: "aspect_ratio",
      sizeParam: "aspect_ratio",
      sizes: ["1:1", "16:9", "9:16", "4:3", "3:4", "3:2", "2:3", "2:1", "1:2"],
      maxN: 4,
    },
  },

  // ---------- 其他 ----------
  {
    id: "recraft",
    label: "Recraft",
    vendor: "Recraft",
    description: "擅长设计稿、插画和品牌视觉。",
    pattern: /recraft/i,
    capabilities: {
      sizes: ["1024x1024", "1365x1024", "1024x1365", "1536x1024", "1024x1536", "1820x1024", "1024x1820"],
      maxN: 4,
    },
    hint: "可用附加参数 style 指定风格，例如 realistic_image、digital_illustration。",
  },
  {
    id: "ideogram",
    label: "Ideogram",
    vendor: "Ideogram",
    description: "擅长海报、标志和英文文字排版。",
    pattern: /ideogram/i,
    capabilities: {
      sizes: ["1024x1024", "1312x736", "736x1312", "1152x864", "864x1152", "1248x832", "832x1248"],
    },
  },
  {
    id: "firefly",
    label: "Adobe Firefly",
    vendor: "Adobe",
    description: "Adobe 商用素材友好的文生图模型。",
    pattern: /firefly/i,
    capabilities: { sizes: ["2048x2048", "2304x1792", "1792x2304", "2688x1536", "1536x2688"], maxN: 4 },
  },
];

const genericImagePattern =
  /image|dall-?e|diffusion|sdxl|\bsd3|midjourney|kolors|hidream|hunyuan.*(?:dit|t2i)|photon|playground|cogview|txt2img|t2i/i;
const nonImagePattern = /video|t2v|i2v|embed|vision|caption|upscale|audio|tts/i;

export interface ResolvedPreset {
  presetId: string | null;
  vendor: string;
  description: string;
  hint: string | null;
  capabilities: ModelCapabilities;
}

/** knownImage: 网关已声明是图片模型时，跳过按名称排除非图片模型的判断 */
export function findModelPreset(modelName: string, knownImage = false): ModelPreset | null {
  return !knownImage && nonImagePattern.test(modelName) ? null : modelPresets.find((preset) => preset.pattern.test(modelName)) ?? null;
}

export function presetCapabilities(preset: ModelPreset): ModelCapabilities {
  return normalizeCapabilities({
    ...conservativeCapabilities,
    // 由尺寸规则推导
    resolutions: undefined,
    customSize: undefined,
    ...preset.capabilities,
  });
}

export function resolveModelPreset(modelName: string, knownImage = false): ResolvedPreset {
  const preset = findModelPreset(modelName, knownImage);
  return {
    presetId: preset?.id ?? null,
    vendor: preset?.vendor ?? "",
    description: preset?.description ?? "",
    hint: preset?.hint ?? null,
    capabilities: preset ? presetCapabilities(preset) : normalizeCapabilities(conservativeCapabilities),
  };
}

/** 渠道的 /models 往往混有文本、语音模型；用于导入时的默认勾选 */
export function looksLikeImageModel(modelName: string): boolean {
  return !nonImagePattern.test(modelName) && (findModelPreset(modelName) !== null || genericImagePattern.test(modelName));
}

/** "openai/gpt-image-1" -> "gpt-image-1" */
export function displayNameForModel(modelName: string): string {
  return modelName.split("/").filter(Boolean).at(-1) ?? modelName;
}
