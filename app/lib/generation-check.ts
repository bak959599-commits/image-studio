// 提交生成前的检查，以及把错误对应到界面上的字段。前后端共用的纯函数。
import { customSizeError, isResolutionTier, supportsMode } from "./model-capabilities";
import type { PriceQuote } from "./pricing";
import type { GenerationMode, PublicImageModel, TemplateVariableDefinition } from "./types";

/** 提示词长度上限，案例库里最长的约 8100 字符 */
export const maxPromptLength = 10_000;

export type ProblemField = "model" | "prompt" | "reference" | "size" | "quality" | "price" | `variable:${string}`;

export interface GenerationProblem {
  field: ProblemField;
  message: string;
}

export interface GenerationDraft {
  model: PublicImageModel | null;
  modelsLoaded: boolean;
  mode: GenerationMode;
  prompt: string;
  /** 会话开启固定提示词时可以不填 */
  promptOptional?: boolean;
  referenceCount: number;
  /** 图生图缺少参考图时的说明，不同页面添加图片的方式不同 */
  missingReference: string;
  /** 必填但没有填写的模板变量 */
  missingVariables?: TemplateVariableDefinition[];
  resolution: string;
  quote: PriceQuote | null;
}

/** 不发请求就能确定的问题，按页面从上到下的顺序只返回第一个。余额可能刚被调整过，由服务端判断 */
export function findGenerationProblem(draft: GenerationDraft): GenerationProblem | null {
  const { missingVariables = [], mode, model, prompt, quote, referenceCount, resolution } = draft;
  if (!model) {
    return {
      field: "model",
      message: draft.modelsLoaded ? "当前没有可用的模型，请联系管理员配置。" : "模型列表还在加载，请稍候再试。",
    };
  }
  if (!supportsMode(mode, model.capabilities)) {
    return {
      field: "model",
      message: mode === "text_to_image" ? "当前模型只支持图生图，请更换模型。" : "当前模型不支持图生图，请更换模型。",
    };
  }
  if (missingVariables.length > 0) {
    return {
      field: `variable:${missingVariables[0].key}`,
      message: `请先填写：${missingVariables.map((variable) => variable.label).join("、")}`,
    };
  }
  if (!prompt.trim() && !draft.promptOptional) {
    return { field: "prompt", message: "请先输入提示词。" };
  }
  if (prompt.trim().length > maxPromptLength) {
    return { field: "prompt", message: `提示词过长：${prompt.trim().length} 个字符，最多 ${maxPromptLength} 个。` };
  }
  if (mode !== "text_to_image" && referenceCount === 0) {
    return { field: "reference", message: draft.missingReference };
  }
  if (mode !== "text_to_image" && referenceCount > model.capabilities.maxReferenceImages) {
    return { field: "reference", message: `当前模型最多使用 ${model.capabilities.maxReferenceImages} 张参考图，现在有 ${referenceCount} 张。` };
  }
  const sizeError =
    resolution !== "auto" && !isResolutionTier(resolution) ? customSizeError(resolution, model.capabilities) : null;
  if (sizeError) {
    return { field: "size", message: `尺寸不可用：${sizeError}` };
  }
  if (quote && quote.error !== null) {
    return { field: problemField(quote.error) ?? "size", message: quote.error };
  }
  return null;
}

/** 服务端返回的错误对应哪个字段；无法判断时返回 null，只在按钮旁显示 */
export function problemField(message: string, status?: number): ProblemField | null {
  if (status === 402 || status === 409) {
    return "price";
  }
  const text = message.replace(/「[^」]*」/g, ""); // 模型名、文件名里可能含有下面的关键词
  const rules: Array<[RegExp, ProblemField]> = [
    [/请更换模型|重新选择模型|未配置|没有可用的模型/, "model"],
    [/参考图|图片格式|仅支持 PNG/i, "reference"],
    [/分辨率|尺寸|比例/, "size"],
    [/画质/, "quality"],
    [/prompt|提示词/i, "prompt"],
  ];
  return rules.find(([pattern]) => pattern.test(text))?.[1] ?? null;
}
