"use client";

import { useEffect, useState } from "react";
import { useActionFeedback } from "@/components/action-feedback";
import { generationParams, sizeProblem, useQuote, useTextTokens } from "@/components/generation-controls";
import { useImageModels } from "@/components/image-models";
import { findGenerationProblem } from "@/lib/generation-check";
import type { ImageSizeOption } from "@/lib/image-options";
import { supportsMode } from "@/lib/model-capabilities";
import { coerceSelection } from "@/lib/pricing";
import { createTask } from "./canvas-api";
import type { CanvasCommands } from "./commands";
import type { CanvasMode, CanvasQuantity } from "./document";
import { maxReferences, plannedInput } from "./references";
import type { CanvasReference, SelectedTask } from "./references";
import { isWithdrawn } from "./session";

/** 触发生成的两个按钮 */
type GenerateAnchor = "canvas-generate" | "canvas-rerun";

interface RunSettings {
  prompt: string;
  mode: CanvasMode;
  modelId: string | null;
  size: ImageSizeOption;
  resolution: string;
  quality: string;
  quantity: CanvasQuantity;
  references: CanvasReference[];
}

const missingReference = "图生图需要参考图：请先在画布里选中至少一张图片，或切换到文生图。";
const notReady = "画布还没有准备好，请稍候再试。";

/** 右侧“生成控制”的内容，以及提交生成。refusal 是现在不能生成的原因 */
export function useCanvasGeneration(commands: CanvasCommands, ready: boolean, references: CanvasReference[], refusal: string | null) {
  const [mode, setMode] = useState<CanvasMode>("text_to_image");
  const [prompt, setPrompt] = useState("");
  const [negativePrompt, setNegativePrompt] = useState("低清晰度，模糊，变形，多余文字");
  const [size, setSize] = useState<ImageSizeOption>("auto");
  const [resolution, setResolution] = useState("auto");
  const [quality, setQuality] = useState("");
  const [quantity, setQuantity] = useState<CanvasQuantity>(1);
  const [referenceStrength, setReferenceStrength] = useState(0.65);
  const [styleStrength, setStyleStrength] = useState(0.7);
  const { perform, report, reportProblem, state: feedback } = useActionFeedback();

  const imageModels = useImageModels();
  const { selectedModel, selectModel } = imageModels;
  const capabilities = selectedModel?.capabilities ?? null;
  const canUseReferences = capabilities?.imageEdit ?? true;
  const referenceLimit = canUseReferences ? Math.min(maxReferences, capabilities?.maxReferenceImages ?? maxReferences) : 0;

  useEffect(() => {
    if (capabilities) {
      setMode((current) => (supportsMode(current, capabilities) ? current : capabilities.textToImage ? "text_to_image" : "image_to_image"));
    }
  }, [capabilities]);

  useEffect(() => {
    if (!selectedModel || sizeProblem(selectedModel, resolution)) {
      return; // 正在输入自定义尺寸时不要打断
    }
    const next = coerceSelection(selectedModel.price, selectedModel.capabilities, { size, resolution, quality });
    setSize(next.size);
    setResolution(next.resolution);
    setQuality(next.quality);
  }, [quality, resolution, selectedModel, size]);

  const hasReferences = references.length > 0;
  useEffect(() => {
    if (hasReferences) {
      setMode("image_to_image"); // 取消选中后停在图生图，不能悄悄变成不带参考图的文生图
    }
  }, [hasReferences]);

  const { mode: effectiveMode, used } = plannedInput(capabilities, mode, references);
  const usedReferences = used.length;
  const textTokens = useTextTokens(selectedModel, { mode: effectiveMode, prompt, negativePrompt, referenceStrength, styleStrength });
  const quote = useQuote(selectedModel, { size, resolution, quality: quality || null, quantity, referenceCount: usedReferences, textTokens });

  function chooseMode(next: CanvasMode): void {
    setMode(next);
    if (next === "text_to_image" && references.length > 0) {
      commands.clearSelection(); // 选中的图会让它一直是图生图
    }
  }

  async function submit(): Promise<void> {
    if (!ready || refusal) {
      report({ anchor: "canvas-generate", tone: "error", text: refusal ?? notReady });
      return;
    }
    const problem = findGenerationProblem({
      model: selectedModel, modelsLoaded: imageModels.loaded, mode: effectiveMode, prompt,
      referenceCount: usedReferences, missingReference, resolution, quote,
    });
    if (problem) {
      reportProblem("canvas-generate", problem);
      return;
    }
    await run("canvas-generate", { prompt, mode: effectiveMode, modelId: selectedModel?.id ?? null, size, quality, resolution, quantity, references: used });
  }

  async function run(anchor: GenerateAnchor, settings: RunSettings): Promise<void> {
    if (!ready || refusal) {
      report({ anchor, tone: "error", text: refusal ?? notReady });
      return;
    }
    const text = settings.prompt.trim();
    const wanted = plannedInput(null, settings.mode, settings.references).mode;
    // 面板生成时使用当前所选模型；重跑节点时沿用原模型，已下线则退回可用模型
    const model = imageModels.models.find((item) => item.id === settings.modelId) ?? imageModels.resolveModel(null, wanted);
    const { mode: runMode, used } = plannedInput(model?.capabilities ?? null, settings.mode, settings.references);
    const problem = findGenerationProblem({
      model, modelsLoaded: imageModels.loaded, mode: runMode, prompt: text, referenceCount: used.length,
      missingReference, resolution: "auto", quote: null, // 尺寸和画质由 generationParams 收敛
    });
    if (problem || !model) {
      if (problem) {
        reportProblem(anchor, problem, anchor === "canvas-generate" ? undefined : () => null);
      }
      return;
    }
    const params = generationParams(model, {
      size: settings.size, resolution: settings.resolution, quality: settings.quality, quantity: settings.quantity, referenceCount: used.length,
      text: { mode: runMode, prompt: text, negativePrompt, referenceStrength, styleStrength },
    });
    const imageIds = used.map((reference) => reference.imageId);
    const { session } = commands;
    const fields = anchor === "canvas-generate" ? (field: string) => field : undefined;
    // 两个按钮共用一把锁：提交后面板会伸缩，双击的第二下可能落到另一个上
    await perform(anchor, { pending: "正在提交...", failure: "任务提交失败，请重试。", fields, lock: "canvas-task" }, async () => {
      let goBack = (): void => undefined;
      session.notify(null); // 放在锁里面：被挡住的重复点击不能清掉还没看到的提示
      await session.submit(
        {
          prompt: text, mode: runMode, modelId: model.id, modelName: model.label, size: params.size as ImageSizeOption, quality: params.quality ?? "",
          resolution: params.resolution, quantity: settings.quantity, referenceIds: used.map((reference) => reference.nodeId),
        },
        commands.center(),
        (ownerId) => createTask({
          mode: runMode, prompt: text, negativePrompt, ...params, quantity: settings.quantity, templateId: null,
          sourceImageId: imageIds[0] ?? null, sourceImageIds: imageIds.length > 1 ? imageIds : undefined, referenceStrength, styleStrength,
        }, ownerId),
        (box) => {
          goBack = commands.visit(box);
        },
      ).catch((caught: unknown) => {
        if (isWithdrawn(caught)) {
          goBack(); // 刚放上去的节点收回了
        }
        throw caught;
      });
      return runMode === "image_to_image" ? `任务已提交，已基于 ${imageIds.length} 张选中结果继续生成。` : "任务已提交，结果会自动落到画布里。";
    });
  }

  /** 把节点当时的设置填回面板 */
  function applySettings({ mode: taskMode, node }: SelectedTask): void {
    setPrompt(node.prompt);
    setMode(taskMode);
    setQuantity(node.quantity);
    const model = imageModels.models.find((item) => item.id === node.modelId) ?? selectedModel;
    if (model) {
      selectModel(model.id);
      setSize(node.size);
      setResolution(node.resolution);
      setQuality(node.quality);
    }
  }

  function rerun({ incoming, mode: taskMode, node }: SelectedTask): Promise<void> {
    return run("canvas-rerun", {
      prompt: node.prompt, mode: taskMode, modelId: node.modelId ?? selectedModel?.id ?? null, size: node.size, quality: node.quality,
      resolution: node.resolution, quantity: node.quantity, references: incoming,
    });
  }

  return {
    form: {
      mode: effectiveMode, chooseMode, prompt, setPrompt, negativePrompt, setNegativePrompt, size, setSize, resolution, setResolution, quality, setQuality,
      quantity, setQuantity, referenceStrength, setReferenceStrength, styleStrength, setStyleStrength,
    },
    imageModels, capabilities, canUseReferences, referenceLimit, used, quote, refusal, feedback, busy: feedback.pending.size > 0, submit, rerun, applySettings,
  };
}

export type CanvasGeneration = ReturnType<typeof useCanvasGeneration>;
