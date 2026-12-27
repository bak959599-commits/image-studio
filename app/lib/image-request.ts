// 按模型能力拼装 OpenAI Images API 请求参数。纯函数，便于测试；不负责发请求。
import { composeConversationPrompt } from "./conversation-prompt";
import { resolveModelSize, stillAcceptsSize } from "./model-capabilities";
import type { ModelCapabilities } from "./model-capabilities";
import { estimateTextTokens } from "./token-model";
import type { GenerationMode, GenerationTaskRow } from "./types";

type RequestTask = Pick<
  GenerationTaskRow,
  "mode" | "prompt" | "negative_prompt" | "size" | "resolution" | "requested_size" | "quality" | "reference_strength" | "style_strength" | "reference_image_id"
>;

/** 发给上游的尺寸：创建任务时已确定并据此计价，不能按当前规则重新换算。早期任务没有记录，只能现算 */
export function taskModelSize(
  task: Pick<RequestTask, "size" | "resolution" | "requested_size">,
  capabilities: ModelCapabilities,
): string | null {
  return task.resolution === null ? resolveModelSize(task.size, capabilities) : task.requested_size;
}

/** 模型已不支持任务计价时的尺寸或画质时返回原因。此时必须放弃任务，不能改发别的参数 */
export function staleTaskReason(
  task: Pick<RequestTask, "size" | "resolution" | "requested_size" | "quality">,
  capabilities: ModelCapabilities,
): string | null {
  const size = taskModelSize(task, capabilities);
  const unsupported = [
    size && !stillAcceptsSize(size, capabilities, task.size, task.resolution ?? "auto") ? `尺寸 ${size}` : "",
    task.quality && !capabilities.qualities.includes(task.quality) ? `画质 ${task.quality}` : "",
  ].filter(Boolean);
  return unsupported.length > 0
    ? `排队期间模型设置有变化，已不支持本次选择的${unsupported.join("和")}。费用已全额退回，请重新选择后提交`
    : null;
}

type PromptTask = Pick<
  RequestTask,
  "mode" | "prompt" | "negative_prompt" | "reference_strength" | "style_strength" | "reference_image_id"
>;

/** 创建任务前就能确定的、会影响提示词的全部内容 */
export interface RequestText {
  mode: GenerationMode;
  prompt: string;
  negativePrompt: string | null;
  /** 会话固定提示词；不套用时为 null */
  fixedPrompt?: string | null;
  referenceStrength: number;
  styleStrength: number;
  /** 会话里除主图外还有参考图 */
  hasExtraReferences?: boolean;
}

/** 估算实际发给模型的文字 token。与 worker 用同一个函数拼装，因此包含固定提示词、负面词和图生图说明 */
export function requestTextTokens(text: RequestText, capabilities: Pick<ModelCapabilities, "promptHints">): number {
  return estimateTextTokens(
    buildImagePrompt(
      {
        mode: text.mode,
        prompt: composeConversationPrompt(text.prompt, text.fixedPrompt).finalPrompt,
        negative_prompt: text.negativePrompt,
        reference_strength: text.referenceStrength,
        style_strength: text.styleStrength,
        reference_image_id: text.hasExtraReferences ? "extra" : null,
      },
      capabilities,
    ),
  );
}

export function buildImagePrompt(task: PromptTask, capabilities: Pick<ModelCapabilities, "promptHints">): string {
  const parts = [task.prompt.trim()];
  if (task.negative_prompt && task.negative_prompt.trim() !== "") {
    parts.push(`避免出现：${task.negative_prompt.trim()}`);
  }

  if (task.mode !== "text_to_image") {
    if (capabilities.promptHints) {
      parts.push(`参考强度：${task.reference_strength.toFixed(2)}；风格强度：${task.style_strength.toFixed(2)}。`);
    }
    if (task.reference_image_id) {
      parts.push("图片参考关系：第一张图片是需要处理的主图，后续图片是额外参考图；请以主图为基础，结合参考图和文字提示进行二次生成。");
    }
  }

  return parts.join("\n");
}

/** 生成与编辑接口共用的参数。只包含模型声明支持的字段。 */
export function buildImageRequestParams(
  task: RequestTask,
  model: string,
  capabilities: ModelCapabilities,
  quantity: number,
): Record<string, unknown> {
  // extraParams 在最前面：用户显式选择的参数优先于管理员预置的默认值。
  const params: Record<string, unknown> = {
    ...capabilities.extraParams,
    model,
    prompt: buildImagePrompt(task, capabilities),
  };

  // n 的默认值就是 1：只在需要多张时发送，避免被不认识该字段的供应商拒绝。
  const count = Math.min(quantity, capabilities.maxN);
  if (count > 1) {
    params.n = count;
  }
  const size = taskModelSize(task, capabilities);
  if (size) {
    params[capabilities.sizeParam] = size;
  }
  if (task.quality && capabilities.qualities.includes(task.quality)) {
    params.quality = task.quality;
  }
  return params;
}

/** multipart 只能传字符串：对象和数组序列化为 JSON，空值跳过 */
export function toFormFields(params: Record<string, unknown>): Array<[string, string]> {
  return Object.entries(params)
    .filter(([, value]) => value !== null && value !== undefined)
    .map(([key, value]) => [key, typeof value === "object" ? JSON.stringify(value) : String(value)]);
}

/** 把剩余张数拆成一批并发请求，每个请求不超过模型的 maxN */
export function planRequestBatch(remaining: number, maxN: number, concurrency: number): number[] {
  const batch: number[] = [];
  let left = remaining;
  while (left > 0 && batch.length < Math.max(1, concurrency)) {
    const count = Math.min(left, Math.max(1, maxN));
    batch.push(count);
    left -= count;
  }
  return batch;
}
