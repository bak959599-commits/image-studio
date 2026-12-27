// 保存模板之前的检查，说明哪一项要改、怎么改。限制与 lib/validation.ts 的 createTemplateSchema 相同。不依赖界面，便于测试。
import { maxPromptLength } from "@/lib/generation-check";
import type { TemplateVariableDefinition, TemplateVariableOption } from "@/lib/types";

const maxNameLength = 80;
const maxVariables = 12;
const maxVariableTextLength = 40;
const maxOptions = 12;
const maxOptionValueLength = 120;

export interface TemplateProblem {
  /** 输入框的 id，也是包住它的 FeedbackField 的 name */
  field: string;
  message: string;
}

/** 变量那一行里的输入框 */
export const variableField = (index: number, part: "Key" | "Label" | "Type" | "Options"): string => `templateVariable${part}-${index}`;

function findOptionProblem(options: TemplateVariableOption[]): string | null {
  for (const [index, { label, value }] of options.entries()) {
    const [labelLength, valueLength] = [label.trim().length, value.trim().length];
    if (labelLength > maxVariableTextLength) {
      return `第 ${index + 1} 个选项的文字最多 ${maxVariableTextLength} 个字，现在有 ${labelLength} 个。内容较长时，可以写成“短的文字=完整内容”`;
    }
    if (valueLength > maxOptionValueLength) {
      return `第 ${index + 1} 个选项等号后面的内容最多 ${maxOptionValueLength} 个字，现在有 ${valueLength} 个`;
    }
  }
  return options.length > maxOptions ? `下拉选项最多 ${maxOptions} 个，现在有 ${options.length} 个` : null;
}

/** 从上往下第一个有问题的地方；都没有问题时为 null */
export function findTemplateProblem({ defaultPrompt, name, templateVariables }: { name: string; defaultPrompt: string; templateVariables: TemplateVariableDefinition[] }): TemplateProblem | null {
  const nameLength = name.trim().length;
  if (nameLength === 0) {
    return { field: "templateName", message: "请填写模板名称" };
  }
  if (nameLength > maxNameLength) {
    return { field: "templateName", message: `模板名称最多 ${maxNameLength} 个字，现在有 ${nameLength} 个` };
  }
  const promptLength = defaultPrompt.trim().length;
  if (promptLength === 0) {
    return { field: "templatePrompt", message: "请填写默认 prompt" };
  }
  if (promptLength > maxPromptLength) {
    return { field: "templatePrompt", message: `默认 prompt 最多 ${maxPromptLength} 个字，现在有 ${promptLength} 个` };
  }
  for (const [index, { key, label, options, type }] of templateVariables.entries()) {
    if (!key.trim()) {
      return { field: variableField(index, "Key"), message: `变量 ${index + 1} 没有填占位符 key。不需要这个变量的话，请删掉它` };
    }
    if (key.trim().length > maxVariableTextLength) {
      return { field: variableField(index, "Key"), message: `占位符 key 最多 ${maxVariableTextLength} 个字` };
    }
    if (label.trim().length > maxVariableTextLength) {
      return { field: variableField(index, "Label"), message: `表单名称最多 ${maxVariableTextLength} 个字` };
    }
    const optionProblem = findOptionProblem(options);
    if (optionProblem) {
      // 换成别的输入类型后选项还留着，但不显示，保存时照样要检查
      return type === "select"
        ? { field: variableField(index, "Options"), message: optionProblem }
        : { field: variableField(index, "Type"), message: `之前填的下拉选项有问题，请先换回“下拉选项”再改：${optionProblem}` };
    }
  }
  if (templateVariables.length > maxVariables) {
    return { field: variableField(maxVariables, "Key"), message: `最多 ${maxVariables} 个变量，请删掉多出来的` };
  }
  return null;
}
