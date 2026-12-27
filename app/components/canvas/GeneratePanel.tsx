"use client";

/* eslint-disable @next/next/no-img-element */
import { Loader2, Send } from "lucide-react";
import clsx from "clsx";
import { ActionMessage, FeedbackField } from "@/components/action-feedback";
import { PriceSummary, SizeControls } from "@/components/generation-controls";
import { ImageModelPicker, QualityField } from "@/components/image-models";
import { AreaIcon } from "@/components/tone";
import type { CanvasQuantity } from "./document";
import { ignoreHeldKey } from "./guarded-click";
import type { CanvasReference } from "./references";
import type { CanvasGeneration } from "./use-canvas-generation";

const quantities: CanvasQuantity[] = [1, 2, 4];

const referenceLabel = (reference: CanvasReference): string => (reference.via === "task" ? "节点结果" : reference.origin === "generated" ? "生成图" : "上传图");

interface GeneratePanelProps {
  generation: CanvasGeneration;
  references: CanvasReference[];
  uploading: boolean;
  onShowReference: (nodeId: string) => void;
}

export function GeneratePanel({ generation, onShowReference, references, uploading }: GeneratePanelProps) {
  const { canUseReferences, capabilities, form, imageModels, quote, referenceLimit, refusal, submit, used } = generation;
  const { selectedModel } = imageModels;
  const busy = uploading || generation.busy;
  const count = references.length;
  const fromTask = references.some((reference) => reference.via === "task");
  const isEdit = form.mode === "image_to_image";
  return (
    <div className="canvas-generate-card">
      <div className="canvas-panel-title">
        <strong><AreaIcon area="params" />生成控制</strong>
        <span data-mode={form.mode}>{isEdit ? "继续图生图" : "文生图"}</span>
      </div>

      <div className="canvas-workflow-hint">
        <strong>{count === 0 ? "每次生成都会创建一个流程节点" : fromTask ? "下一次生成会基于所选节点的结果" : "下一次生成会继承选中图片"}</strong>
        <p>
          {count === 0
            ? "选中上一轮生成图，或直接选中已完成的任务节点，都可以继续基于结果改图。"
            : fromTask
              ? `已从选中的任务节点反查到 ${count} 张结果图，新需求会走“上一轮结果 → 新任务节点 → 新结果组”。`
              : `已选中 ${count} 张参考图，提交后会在画布中生成“参考图 → 任务节点 → 结果组”的关系。`}
        </p>
      </div>

      <FeedbackField name="model">
        <ImageModelPicker id="canvasModel" state={imageModels} />
      </FeedbackField>
      {!canUseReferences && count > 0 ? <p className="canvas-reference-note">当前模型不支持图生图，画布中选中的图片不会参与本次生成。</p> : null}

      <div className="canvas-mode-switch" role="group" aria-label="生成模式">
        {!capabilities || capabilities.textToImage ? (
          <button data-mode="text_to_image" className={clsx(!isEdit && "active")} type="button" aria-pressed={!isEdit} onClick={() => form.chooseMode("text_to_image")}>文生图</button>
        ) : null}
        {canUseReferences ? (
          <button data-mode="image_to_image" className={clsx(isEdit && "active")} type="button" aria-pressed={isEdit} onClick={() => form.chooseMode("image_to_image")}>图生图</button>
        ) : null}
      </div>

      {isEdit ? (
        <FeedbackField name="reference">
          <section className="canvas-reference-box">
            <div>
              <strong>参考图</strong>
              <span>{used.length}/{referenceLimit}</span>
            </div>
            {count > 0 ? (
              <>
                <div className="canvas-reference-list">
                  {used.map((reference) => (
                    <button key={reference.nodeId} type="button" onClick={() => onShowReference(reference.nodeId)}>
                      <img src={reference.url} alt={reference.name} />
                      <span>{referenceLabel(reference)}</span>
                    </button>
                  ))}
                </div>
                <p className="canvas-reference-note">
                  {fromTask ? "当前从任务节点读取结果图；如果只想基于其中一张，单独选中那张图即可。" : `多选图片会一起作为参考输入，当前模型最多取前 ${referenceLimit} 张。`}
                  {count > used.length ? `选中的另外 ${count - used.length} 张不会带上。` : null}
                </p>
              </>
            ) : (
              <p>在画布中选中图片后，会自动作为图生图参考。</p>
            )}
          </section>
        </FeedbackField>
      ) : null}

      <FeedbackField name="prompt">
        <label className="field">
          <span>Prompt</span>
          <textarea className="textarea canvas-prompt" value={form.prompt} placeholder="描述你想生成或修改的画面..." onChange={(event) => form.setPrompt(event.target.value)} />
        </label>
      </FeedbackField>

      <FeedbackField name="size" className="canvas-size-fields">
        <SizeControls id="canvas" model={selectedModel} size={form.size} resolution={form.resolution} quality={form.quality} onSizeChange={form.setSize} onResolutionChange={form.setResolution} />
      </FeedbackField>

      <FeedbackField name="quality">
        <QualityField id="canvasQuality" model={selectedModel} value={form.quality} size={form.size} resolution={form.resolution} onChange={form.setQuality} />
      </FeedbackField>

      <div className="field-row compact">
        <div className="field">
          <span>数量</span>
          <div className="segmented quantity-segment">
            {quantities.map((item) => (
              <button className={clsx(form.quantity === item && "active")} key={item} type="button" aria-pressed={form.quantity === item} onClick={() => form.setQuantity(item)}>{item}</button>
            ))}
          </div>
        </div>
        {capabilities?.promptHints && isEdit ? (
          <label className="field">
            <span>参考强度</span>
            <input className="input" type="number" min={0} max={1} step={0.05} value={form.referenceStrength} onChange={(event) => form.setReferenceStrength(Number(event.target.value))} />
          </label>
        ) : null}
      </div>

      <details className="canvas-advanced">
        <summary>高级参数</summary>
        <label className="field">
          <span>负向提示词</span>
          <textarea className="textarea" value={form.negativePrompt} onChange={(event) => form.setNegativePrompt(event.target.value)} />
        </label>
        {capabilities?.promptHints && isEdit ? (
          <label className="field">
            <span>风格强度</span>
            <input className="input" type="number" min={0} max={1} step={0.05} value={form.styleStrength} onChange={(event) => form.setStyleStrength(Number(event.target.value))} />
          </label>
        ) : null}
      </details>

      <FeedbackField name="price">
        <PriceSummary quote={quote} quantity={form.quantity} />
      </FeedbackField>
      <p className="canvas-generate-summary">
        <span data-mode={form.mode}>{isEdit ? "图生图" : "文生图"}</span>
        {used.length > 0 ? `带 ${used.length} 张参考图` : "不带参考图"}
        {used.map((reference) => <img key={reference.nodeId} src={reference.url} alt="" />)}
      </p>
      {refusal ? <p className="error-text">{refusal}</p> : null}
      {/* 提交时不用 disabled：按钮会丢掉焦点，接着按退格就可能删到别的东西 */}
      <button className="canvas-generate-button" type="button" aria-disabled={busy || refusal !== null} onKeyDown={ignoreHeldKey} onClick={() => (busy || refusal ? undefined : void submit())}>
        {busy ? <Loader2 size={18} aria-hidden="true" /> : <Send size={18} aria-hidden="true" />}
        {uploading ? "图片上传中" : busy ? "提交中" : isEdit ? "基于选中结果继续生成" : "生成到画布"}
      </button>
      <ActionMessage anchor="canvas-generate" />
    </div>
  );
}
