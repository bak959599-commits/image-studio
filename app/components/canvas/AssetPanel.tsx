"use client";

/* eslint-disable @next/next/no-img-element */
import { Copy, Download, ImagePlus, Loader2, MousePointer2, RefreshCw, Upload } from "lucide-react";
import clsx from "clsx";
import { useRef } from "react";
import { formatDateTime, modeLabels } from "@/components/client-api";
import { imagePixels } from "@/components/generation-controls";
import { AreaIcon, ModelName } from "@/components/tone";
import { ClampText } from "@/components/ui/ClampText";
import type { PublicImage } from "@/lib/types";
import { libraryDragType } from "./drag-drop";
import { maxReferences } from "./references";
import type { SaveStatus } from "./saver";

const saveLabels: Record<SaveStatus["state"], string> = {
  saved: "已保存", pending: "待保存", saving: "保存中", retrying: "没存上，重试中", rejected: "保存失败", conflict: "未保存", stopped: "已停止保存",
  signedOut: "未保存", otherAccount: "未保存", held: "未保存",
};
/** 状态颜色在 app/palette.css；其余状态都是没有存上 */
const calmStates: ReadonlyArray<SaveStatus["state"]> = ["saved", "pending", "saving"];

interface AssetPanelProps {
  /** null 表示画布还在加载 */
  save: SaveStatus | null;
  images: PublicImage[];
  loading: boolean;
  error: string;
  onRefresh: () => void;
  onUpload: (files: File[]) => void;
  onAdd: (image: PublicImage) => void;
  onLocate: (image: PublicImage) => void;
  onReference: (image: PublicImage) => void;
  onCopyPrompt: (prompt: string) => void;
  onDownload: (image: PublicImage) => void;
}

export function AssetPanel({ error, images, loading, onAdd, onCopyPrompt, onDownload, onLocate, onReference, onRefresh, onUpload, save }: AssetPanelProps) {
  const inputRef = useRef<HTMLInputElement | null>(null);
  return (
    <aside className="canvas-asset-panel nokey">
      <div className="canvas-panel-header">
        <div>
          <h1><AreaIcon area="canvas" />图片画布</h1>
          <p>无限画布、参考图选择、批量生成和结果整理在同一个空间完成。</p>
        </div>
        <span className={clsx("canvas-save-state", !save ? "loading" : calmStates.includes(save.state) ? save.state : "error")}>
          {!save || save.state === "saving" ? <Loader2 size={14} aria-hidden="true" /> : null}
          {save ? saveLabels[save.state] : "加载中"}
        </span>
      </div>

      <div className="canvas-upload-card">
        <button className="canvas-upload-zone" type="button" onClick={() => inputRef.current?.click()}>
          <Upload size={18} aria-hidden="true" />
          <span>上传 / 拖拽 / 粘贴图片到画布</span>
          <small>可作为图生图参考，最多选中 {maxReferences} 张</small>
        </button>
        <input
          ref={inputRef}
          id="canvas-upload"
          className="sr-only"
          type="file"
          accept="image/png,image/jpeg,image/webp"
          multiple
          onChange={(event) => {
            onUpload(Array.from(event.target.files ?? []));
            event.currentTarget.value = "";
          }}
        />
      </div>

      <div className="canvas-library-head">
        <strong>历史素材</strong>
        <button className="icon-button" type="button" onClick={onRefresh} disabled={loading} title="刷新素材" aria-label="刷新素材">
          <RefreshCw size={15} aria-hidden="true" />
        </button>
      </div>
      {error ? <p className="canvas-empty-copy error-text">{error}</p> : null}
      <div className="canvas-history-list">
        {images.map((image) => (
          <article className="canvas-history-item" key={image.id}>
            <button
              className="canvas-history-thumb"
              type="button"
              title="定位或加入画布，也可以直接拖到画布上"
              draggable
              onClick={() => onLocate(image)}
              onDragStart={(event) => {
                event.dataTransfer.setData(libraryDragType, image.id);
                event.dataTransfer.effectAllowed = "copy";
              }}
            >
              <img src={image.url} alt={image.prompt} draggable={false} loading="lazy" decoding="async" />
            </button>
            <div className="canvas-history-copy">
              <strong><ClampText>{image.prompt}</ClampText></strong>
              <span>
                <span data-mode={image.mode}>{modeLabels[image.mode]}</span> · {formatDateTime(image.createdAt)}
                {imagePixels(image) ? ` · ${imagePixels(image)}` : null}
                {image.modelName ? <><br /><ModelName name={image.modelName} /></> : null}
              </span>
            </div>
            <div className="canvas-history-actions">
              <button type="button" title="加入画布" aria-label="加入画布" onClick={() => onAdd(image)}><ImagePlus size={14} aria-hidden="true" /></button>
              <button type="button" title="作为参考" aria-label="作为参考" onClick={() => onReference(image)}><MousePointer2 size={14} aria-hidden="true" /></button>
              <button type="button" title="复制 Prompt" aria-label="复制 Prompt" onClick={() => onCopyPrompt(image.prompt)}><Copy size={14} aria-hidden="true" /></button>
              <button type="button" title="下载图片" aria-label="下载图片" onClick={() => onDownload(image)}><Download size={14} aria-hidden="true" /></button>
            </div>
          </article>
        ))}
      </div>
    </aside>
  );
}
