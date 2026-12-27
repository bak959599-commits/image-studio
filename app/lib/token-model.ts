// 按量计费所需的 token 估算：输出图片用网关公布的公式精确计算，提示词用保守的字符规则估算。纯函数，前后端共用。
import { isPlainObject } from "./model-capabilities";

/**
 * 网关在 pricing.token_model 里公布的公式参数，网站不内置任何厂商常数。
 * 算法见 gateway/README.md；两边用同一份 gateway/tests/token_vectors.json 测试。
 */
export interface TokenModel {
  kind: "gpt_image_patches";
  /** 画质 -> 长边的块数 */
  edgePatches: Record<string, number>;
  pixelOffset: number;
  pixelDivisor: number;
  /** 画质 -> 倍数；没有列出的按 1 */
  scale: Record<string, number>;
}

function positiveNumbers(value: unknown): Record<string, number> | null {
  if (!isPlainObject(value)) {
    return null;
  }
  const entries = Object.entries(value).filter(
    (entry): entry is [string, number] => typeof entry[1] === "number" && Number.isFinite(entry[1]) && entry[1] > 0,
  );
  return entries.length === Object.keys(value).length ? Object.fromEntries(entries) : null;
}

/** 不认识的算法或不完整的参数返回 null：宁可不能按量计费，也不能算错 */
export function parseTokenModel(value: unknown): TokenModel | null {
  if (!isPlainObject(value) || value.kind !== "gpt_image_patches") {
    return null;
  }
  const edgePatches = positiveNumbers(value.edge_patches);
  const scale = value.scale === undefined ? {} : positiveNumbers(value.scale);
  const { pixel_divisor: pixelDivisor, pixel_offset: pixelOffset } = value;
  if (
    !edgePatches || Object.keys(edgePatches).length === 0 || !scale ||
    typeof pixelOffset !== "number" || !(pixelOffset >= 0) || typeof pixelDivisor !== "number" || !(pixelDivisor > 0)
  ) {
    return null;
  }
  return { kind: "gpt_image_patches", edgePatches, pixelOffset, pixelDivisor, scale };
}

/** 一张图片的输出 token；公式没有这个画质时返回 null */
export function outputTokens(model: TokenModel, quality: string, width: number, height: number): number | null {
  if (!Object.hasOwn(model.edgePatches, quality)) {
    return null;
  }
  const longEdge = model.edgePatches[quality];
  const exact = longEdge / (Math.max(width, height) / Math.min(width, height));
  const whole = Math.floor(exact);
  const shortEdge = exact - whole === 0.5 ? whole + (whole % 2) : Math.floor(exact + 0.5); // 恰好一半时取偶数
  const tokens = Math.ceil((longEdge * shortEdge * (model.pixelOffset + width * height)) / model.pixelDivisor);
  return Math.ceil(tokens * (model.scale[quality] ?? 1));
}

const textPieces = /[A-Za-z]+|\d+|[\u3000-\u30ff\u3400-\u9fff\uac00-\ud7af\uff00-\uffef]|\s+|[!-~]|[^]/gu;

/** 一段连续字母的 token 上限：普通单词约每 5 个字母 1 个；全大写和无规律的字母会被切得更碎 */
function letterTokens(letters: string): number {
  const { length } = letters;
  const isWord = length <= 20 && /^[A-Z]?[a-z]+$/.test(letters) && !/[^aeiouy]{5}/.test(letters);
  const isCapitals = length <= 20 && /^[A-Z]+$/.test(letters);
  return Math.max(1.1, length / (isWord ? 5 : isCapitals ? 2.6 : 1.45));
}

/**
 * 提示词 token 的上限估计，用于报价；多估的部分结算时退回。
 * 系数用 o200k 分词器校准：案例库全部提示词、中英混排、代码、全大写以及接近长度上限的文本都不会低估，
 * 通常高出 30%–50%。只有连续的生僻汉字可能超出，见 tests/token-model.test.ts。
 */
export function estimateTextTokens(text: string): number {
  let tokens = 12; // 上游对每个请求额外计入的少量 token
  for (const [piece] of text.matchAll(textPieces)) {
    if (/^[A-Za-z]/.test(piece)) {
      tokens += letterTokens(piece);
    } else if (/^\d/.test(piece)) {
      tokens += Math.ceil(piece.length / 3);
    } else if (/^\s/.test(piece)) {
      tokens += piece === " " ? 0 : 1;
    } else if (/^[!-~]$/.test(piece)) {
      tokens += 1;
    } else if (/^[\uac00-\ud7af]$/.test(piece)) {
      tokens += 1.6;
    } else if (/^[\u3000-\u30ff\u3400-\u9fff\uff00-\uffef]$/.test(piece)) {
      tokens += 1.2;
    } else {
      tokens += new TextEncoder().encode(piece).length; // 表情、其他文字：最多每字节一个
    }
  }
  return Math.ceil(tokens);
}
