// 会话和画布节点的标题来自提示词。标题会存库，因此只保留开头一段，界面上再换行显示。

export const promptTitleLimit = 80;
const cutMark = "...";

const normalize = (value: string): string => value.replace(/\s+/g, " ").trim();

export function titleFromPrompt(prompt: string, fallback: string): string {
  const normalized = normalize(prompt);
  if (!normalized) {
    return fallback;
  }
  return normalized.length > promptTitleLimit ? `${normalized.slice(0, promptTitleLimit)}${cutMark}` : normalized;
}

/** 标题在存库时被截短过，并且 prompts 里有它的原文时，返回完整的原文；否则原样返回 */
export function fullTitle(title: string, prompts: Array<string | null | undefined>): string {
  if (!title.endsWith(cutMark)) {
    return title;
  }
  const start = title.slice(0, -cutMark.length);
  return prompts.map((prompt) => normalize(prompt ?? "")).find((prompt) => prompt.startsWith(start)) ?? title;
}

/** 标题就是这段提示词时，不需要再显示一遍摘要 */
export function repeatsTitle(title: string, prompt: string): boolean {
  return normalize(prompt) === normalize(title);
}
