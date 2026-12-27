// 案例中心“试一试”：把案例参数交给工作台预填。只预填，不提交任务；预填后不改任何内容也必须能直接生成。
import { normalizeImageSizeOption, sizeFromDimensions } from "./image-options";
import type { ImageSizeOption } from "./image-options";
import { renderTemplatePrompt, templateDefaults } from "./template-prompt";
import type { TemplateVariableValues } from "./template-prompt";
import type { TemplateVariableDefinition } from "./types";

export interface CasePrefill {
  title: string;
  prompt: string;
  size: ImageSizeOption;
  /** 案例原本配有参考图；没有参考图时仍按文生图生成 */
  suggestsReference: boolean;
  negativePrompt: string | null;
  referenceStrength: number | null;
  styleStrength: number | null;
  /** 有变量时 prompt 是带占位符的模板 */
  templateVariables: TemplateVariableDefinition[];
}

const referencePattern =
  /(?:upload(?:ed)?|attach(?:ed)?|provided|reference|input|source|original)\s+(?:image|photo|picture|portrait|selfie|face)|上传.{0,8}(?:图|照片|自拍)|参考图|附图|原图|用户图像/i;

/** 案例提示词是否提到了用户提供的图片 */
export function mentionsReferenceImage(prompt: string): boolean {
  return referencePattern.test(prompt);
}

/** 从 "例如：正面、3/4 角度" 这样的占位提示里取第一个例子 */
function exampleFromPlaceholder(placeholder: string | null): string {
  const example = placeholder?.match(/^例如[：:]\s*(.+)$/)?.[1] ?? "";
  return example.split(/、|\s\/\s/)[0].trim();
}

/** 案例变量的初始值：没有默认值的必填项用示例填好，保证可以直接生成 */
export function caseVariableValues(variables: TemplateVariableDefinition[]): TemplateVariableValues {
  const values = templateDefaults(variables);
  for (const variable of variables) {
    if (variable.required && !values[variable.key]) {
      values[variable.key] = exampleFromPlaceholder(variable.placeholder);
    }
  }
  return values;
}

/** 从提示词里识别画面比例，例如 "--ar 3:4"、"9:16 aspect ratio"、"比例 16:9" */
export function sizeFromPrompt(prompt: string): ImageSizeOption | null {
  const ratio = "(\\d{1,2}(?:\\.\\d+)?)\\s*[:：]\\s*(\\d{1,2})(?![\\d:：])";
  const patterns = [
    new RegExp(`--ar\\s+${ratio}`, "i"),
    new RegExp(`(?:aspect[ _-]?ratio|比例|画幅)[^\\d\\n]{0,24}${ratio}`, "i"),
    new RegExp(`(?<![\\d:：.])${ratio}\\s*(?:aspect|ratio|vertical|horizontal|portrait|landscape|比例|竖|横|画幅)`, "i"),
  ];
  for (const pattern of patterns) {
    const match = prompt.match(pattern);
    const width = Number(match?.[1]);
    const height = Number(match?.[2]);
    // 排除时间、比分等明显不是画幅的数字
    if (width > 0 && height > 0 && Math.max(width / height, height / width) <= 3) {
      return sizeFromDimensions(width, height);
    }
  }
  return null;
}

export interface CaseEntry {
  /** 始终从文生图开始：没有参考图也能直接生成，添加参考图后再切换到图生图 */
  mode: "text_to_image";
  prompt: string;
  variableValues: TemplateVariableValues;
  referenceHint: boolean;
  notice: string;
}

/** 工作台打开案例时的初始状态 */
export function caseEntry(prefill: CasePrefill): CaseEntry {
  const hasVariables = prefill.templateVariables.length > 0;
  const variableValues = caseVariableValues(prefill.templateVariables);
  return {
    mode: "text_to_image",
    prompt: hasVariables ? renderTemplatePrompt({ defaultPrompt: prefill.prompt }, variableValues) : prefill.prompt,
    variableValues,
    referenceHint: prefill.suggestsReference,
    notice: hasVariables
      ? `已填入「${prefill.title}」，必填项先用了示例内容。可以直接点击生成，也可以先改成你自己的。`
      : `已填入「${prefill.title}」的提示词和参数，可以直接点击生成，也可以先修改。`,
  };
}

export function parseCasePrefill(raw: string | null): CasePrefill | null {
  try {
    const value = JSON.parse(raw ?? "null") as Partial<CasePrefill> | null;
    if (!value || typeof value.prompt !== "string" || !value.prompt.trim()) {
      return null;
    }
    return {
      title: typeof value.title === "string" ? value.title : "案例",
      prompt: value.prompt,
      size: normalizeImageSizeOption(value.size),
      suggestsReference: value.suggestsReference === true,
      negativePrompt: typeof value.negativePrompt === "string" ? value.negativePrompt : null,
      referenceStrength: typeof value.referenceStrength === "number" ? value.referenceStrength : null,
      styleStrength: typeof value.styleStrength === "number" ? value.styleStrength : null,
      templateVariables: Array.isArray(value.templateVariables) ? value.templateVariables : [],
    };
  } catch {
    return null;
  }
}
