"use client";

/* eslint-disable @next/next/no-img-element */
import Link from "next/link";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, Download, Pencil, RefreshCw, Save, Search, Trash2, UserRound, X } from "lucide-react";
import clsx from "clsx";
import { useImageModels } from "@/components/image-models";
import { ClampText } from "@/components/ui/ClampText";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { ImageLightbox } from "@/components/ui/ImageLightbox";
import { Masonry } from "@/components/ui/Masonry";
import { PhoneSheet } from "@/components/ui/PhoneSheet";
import { SelectMenu } from "@/components/ui/SelectMenu";
import { useAccount } from "@/components/account-context";
import { generationParams, imageAspect, imagePixels } from "@/components/generation-controls";
import type { CurrentUser, GenerationMode, PublicImage, PublicTemplate } from "@/lib/types";
import { ActionMessage, FeedbackProvider, useActionFeedback } from "@/components/action-feedback";
import { apiJson, categoryLabels, copyTextToClipboard, errorText, formatDateTime, modeLabels, postGeneration } from "@/components/client-api";
import { reportFailure } from "@/components/session";
import { ImageDuration } from "@/components/TaskTime";
import { AreaIcon, ModelName } from "@/components/tone";
import { useAutoDismiss } from "@/components/ui/use-auto-dismiss";

const imagesPerPage = 30;

interface ImageListResponse {
  images: PublicImage[];
}

interface TemplateListResponse {
  templates: PublicTemplate[];
}

interface MeResponse {
  user: CurrentUser | null;
}

const allModes = ["", "text_to_image", "image_to_image"] as const;

export function HistoryClient({ embedded = false }: { embedded?: boolean } = {}) {
  const [keyword, setKeyword] = useState("");
  const [mode, setMode] = useState<(typeof allModes)[number]>("");
  const [templateId, setTemplateId] = useState("");
  const [images, setImages] = useState<PublicImage[]>([]);
  const [templates, setTemplates] = useState<PublicTemplate[]>([]);
  const [currentUser, setCurrentUser] = useState<CurrentUser | null>(null);
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [selectionMode, setSelectionMode] = useState(false);
  const [hasMore, setHasMore] = useState(false);
  const nextPage = useRef<{ params: URLSearchParams; page: number; loading: boolean } | null>(null);
  const [openedImage, setOpenedImage] = useState<PublicImage | null>(null);
  const [message, setMessage] = useState("");
  useAutoDismiss(message, setMessage);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  /** 最近一次没有读到。这时列表是空的不代表没有图片 */
  const [loadFailed, setLoadFailed] = useState(false);

  const { resolveModel } = useImageModels();
  const { creditUnit, refreshAccount } = useAccount();
  const { perform, state: feedbackState } = useActionFeedback();

  const templateMap = useMemo(
    () => new Map(templates.map((template) => [template.id, template])),
    [templates],
  );

  const loadImages = useCallback(async () => {
    setLoading(true);
    setError("");
    try {
      const params = new URLSearchParams({ pageSize: String(imagesPerPage) });
      if (keyword.trim()) {
        params.set("keyword", keyword.trim());
      }
      if (mode) {
        params.set("mode", mode);
      }
      if (templateId) {
        params.set("templateId", templateId);
      }

      const payload = await apiJson<ImageListResponse>(`/api/images?${params.toString()}`);
      setImages(payload.images);
      setLoadFailed(false);
      nextPage.current = { params, page: 2, loading: false };
      setHasMore(payload.images.length === imagesPerPage);
      setSelectedIds((current) => current.filter((id) => payload.images.some((image) => image.id === id)));
    } catch (caught) {
      setLoadFailed(true);
      setError(reportFailure(caught, "历史记录加载失败"));
    } finally {
      setLoading(false);
    }
  }, [keyword, mode, templateId]);

  /** 滚动到底部时继续加载下一页 */
  async function loadMore(): Promise<void> {
    const next = nextPage.current;
    if (!next || next.loading) {
      return;
    }
    next.loading = true;
    try {
      const params = new URLSearchParams(next.params);
      params.set("page", String(next.page));
      const payload = await apiJson<ImageListResponse>(`/api/images?${params.toString()}`);
      if (nextPage.current === next) {
        setImages((current) => [...current, ...payload.images.filter((image) => !current.some((item) => item.id === image.id))]);
        next.page += 1;
        setHasMore(payload.images.length === imagesPerPage);
      }
    } catch (caught) {
      setHasMore(false);
      setError(reportFailure(caught, "加载更多失败"));
    } finally {
      next.loading = false;
    }
  }

  useEffect(() => {
    Promise.all([
      apiJson<TemplateListResponse>("/api/templates"),
      apiJson<MeResponse>("/api/auth/me"),
    ])
      .then(([templatesPayload, mePayload]) => {
        setTemplates(templatesPayload.templates);
        setCurrentUser(mePayload.user);
      })
      .catch((caught: unknown) => setError(reportFailure(caught, "页面内容没有加载出来")));
  }, []);

  useEffect(() => {
    loadImages().catch((caught: unknown) => setError(reportFailure(caught, "页面内容没有加载出来")));
  }, [loadImages]);

  async function copyPrompt(value: string): Promise<void> {
    try {
      await copyTextToClipboard(value);
      setMessage("prompt 已复制。");
    } catch (caught) {
      setError(errorText(caught, "复制失败，请手动复制。"));
    }
  }

  const closeImage = useCallback(() => setOpenedImage(null), []);
  const hasFilters = Boolean(keyword.trim() || mode || templateId);
  const selectedCount = selectedIds.length;
  const showImageOwner = currentUser?.role === "admin";

  function toggleImageSelection(imageId: string): void {
    setSelectionMode(true);
    setSelectedIds((current) =>
      current.includes(imageId) ? current.filter((id) => id !== imageId) : [...current, imageId],
    );
  }

  function cancelSelection(): void {
    setSelectionMode(false);
    setSelectedIds([]);
  }

  async function deleteImages(imageIds: string[]): Promise<void> {
    const uniqueIds = Array.from(new Set(imageIds));
    if (uniqueIds.length === 0) {
      return;
    }
    const ok = window.confirm(uniqueIds.length === 1 ? "确定删除这张历史图片吗？" : `确定删除选中的 ${uniqueIds.length} 张历史图片吗？`);
    if (!ok) {
      return;
    }
    setError("");
    setMessage("");

    try {
      if (uniqueIds.length === 1) {
        await apiJson(`/api/images/${uniqueIds[0]}`, { method: "DELETE" });
      } else {
        await apiJson("/api/images", {
          method: "DELETE",
          body: JSON.stringify({ imageIds: uniqueIds }),
        });
      }
      setImages((current) => current.filter((image) => !uniqueIds.includes(image.id)));
      setOpenedImage((current) => (current && uniqueIds.includes(current.id) ? null : current));
      setSelectedIds((current) => current.filter((id) => !uniqueIds.includes(id)));
      if (uniqueIds.length > 1 || uniqueIds.some((id) => selectedIds.includes(id))) {
        setSelectionMode(false);
      }
      setMessage(uniqueIds.length === 1 ? "历史图片已删除。" : `已删除 ${uniqueIds.length} 张历史图片。`);
    } catch (caught) {
      setError(errorText(caught, "删除历史图片失败"));
    }
  }

  async function regenerate(image: PublicImage): Promise<void> {
    const nextMode = image.mode === "edit_image" ? "image_to_image" : image.mode;
    const model = resolveModel(image.modelId, nextMode);
    await perform(`image:${image.id}`, { pending: "正在提交...", failure: "再生成没有提交成功", lock: "history-submit" }, async () => {
      await postGeneration("/api/generation-tasks", {
        mode: nextMode,
        prompt: image.prompt,
        negativePrompt: null,
        ...generationParams(model, {
          size: image.size, resolution: image.resolution, quality: image.quality, quantity: 1,
          referenceCount: nextMode === "text_to_image" ? 0 : 1,
          text: { mode: nextMode, prompt: image.prompt, negativePrompt: null, referenceStrength: 0.6, styleStrength: 0.7 },
        }),
        quantity: 1,
        templateId: image.templateId,
        sourceImageId: image.mode === "text_to_image" ? null : image.id,
        referenceStrength: 0.6,
        styleStrength: 0.7,
      });
      return "已提交再生成任务，完成后会出现在历史记录和工作台。";
    });
    refreshAccount();
  }

  async function saveTemplate(image: PublicImage): Promise<void> {
    const name = window.prompt("模板名称", image.templateName ? `${image.templateName} 副本` : "历史图片模板");
    if (!name) {
      return;
    }

    try {
      await apiJson("/api/templates/from-image", {
        method: "POST",
        body: JSON.stringify({
          imageId: image.id,
          name,
          category: "company",
          description: "从历史记录保存的用户模板",
        }),
      });
      const payload = await apiJson<TemplateListResponse>("/api/templates");
      setTemplates(payload.templates);
      setMessage("用户模板已保存。");
    } catch (caught) {
      setError(errorText(caught, "保存模板失败"));
    }
  }

  const actionsFor = (image: PublicImage) => (
    <div className="card-actions">
      <a className="icon-button" href={image.url} download title="下载">
        <Download size={15} aria-hidden="true" />
        <span className="action-label">下载</span>
      </a>
      <button className="icon-button" type="button" onClick={() => copyPrompt(image.prompt)} title="复制 prompt">
        <Copy size={15} aria-hidden="true" />
        <span className="action-label">复制</span>
      </button>
      <button className="icon-button" type="button" data-swaps="" onClick={() => void regenerate(image)} disabled={feedbackState.pending.has(`image:${image.id}`)} title="再生成">
        <RefreshCw size={15} aria-hidden="true" />
        <span className="action-label">再生成</span>
      </button>
      <Link className="icon-button" href={`/?mode=image_to_image&sourceImageId=${image.id}`} title="用这张图生成">
        <Pencil size={15} aria-hidden="true" />
        <span className="action-label">改图</span>
      </Link>
      <button className="icon-button" type="button" onClick={() => saveTemplate(image)} title="保存为模板">
        <Save size={15} aria-hidden="true" />
        <span className="action-label">存模板</span>
      </button>
      <button className="icon-button danger" type="button" onClick={() => deleteImages([image.id])} title="删除图片">
        <Trash2 size={15} aria-hidden="true" />
        <span className="action-label">删除</span>
      </button>
    </div>
  );

  return (
    <FeedbackProvider value={feedbackState}>
      {!embedded ? (
        <section className="page-heading" data-area="history">
          <div>
            <h1><AreaIcon area="history" />历史记录</h1>
            <p>默认按生成时间倒序展示，可按模式、模板和 prompt 关键词筛选。</p>
          </div>
          <button className="button" type="button" onClick={loadImages} disabled={loading}>
            <RefreshCw size={16} aria-hidden="true" />
            {loading ? "刷新中" : "刷新"}
          </button>
        </section>
      ) : null}

      <section className="history-toolbar">
        <div className="field">
          <label htmlFor="keyword">关键词</label>
          <input
            id="keyword"
            className="input"
            value={keyword}
            onChange={(event) => setKeyword(event.target.value)}
            placeholder="搜索 prompt"
          />
        </div>
        <PhoneSheet
          label="筛选条件"
          summary={[mode ? modeLabels[mode as GenerationMode] : "", templates.find((template) => template.id === templateId)?.name ?? ""].filter(Boolean).join("、") || "全部"}
        >
        <div className="field">
          <label htmlFor="modeFilter">模式</label>
          <select id="modeFilter" className="select" value={mode} onChange={(event) => setMode(event.target.value as typeof mode)}>
            {allModes.map((item) => (
              <option key={item || "all"} value={item}>
                {item ? modeLabels[item as GenerationMode] : "全部模式"}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="templateFilter">模板</label>
          <SelectMenu
            id="templateFilter"
            value={templateId}
            options={[{ value: "", label: "全部模板" }, ...templates.map((template) => ({ value: template.id, label: template.name }))]}
            onChange={setTemplateId}
          />
        </div>
        </PhoneSheet>
        <div className="history-actions">
          <button className="button primary history-action-button" type="button" onClick={loadImages}>
            <Search size={16} aria-hidden="true" />
            筛选
          </button>
          <button
            className="button history-action-button"
            type="button"
            onClick={() => (selectionMode ? cancelSelection() : setSelectionMode(true))}
          >
            {selectionMode ? <X size={16} aria-hidden="true" /> : <Check size={16} aria-hidden="true" />}
            {selectionMode ? "取消" : "选择"}
          </button>
        </div>
      </section>

      {/* 图片列表很长，提示固定在视口内 */}
      <div className={clsx("toast-line floating-toast", error && "error")} role="status" aria-live="polite">{error || message}</div>

      {loading ? (
        <div className="empty-state" aria-busy="true">
          <div>
            <strong>正在加载历史图片</strong>
            <span>请稍候，正在读取最新生成记录。</span>
          </div>
        </div>
      ) : images.length > 0 ? (
        <Masonry
          className={clsx("image-grid", selectionMode && "history-selecting")}
          items={images}
          itemKey={(image) => image.id}
          hasMore={hasMore}
          onMore={() => void loadMore()}
          ratioOf={(image) => (image.pixelHeight || image.height || 1) / (image.pixelWidth || image.width || 1)}
          render={(image) => (
            <article className={clsx("image-card selectable", selectedIds.includes(image.id) && "selected")}>
              <label className="image-select-control">
                <input
                  type="checkbox"
                  checked={selectedIds.includes(image.id)}
                  onChange={() => toggleImageSelection(image.id)}
                  aria-label="选择历史图片"
                />
              </label>
              <button
                className="image-frame-button"
                type="button"
                aria-label={selectionMode ? "选择这张图片" : "查看大图"}
                onClick={() => (selectionMode ? toggleImageSelection(image.id) : setOpenedImage(image))}
              >
                <div className="image-frame" style={imageAspect(image)}>
                  <img src={image.url} alt={image.prompt} loading="lazy" />
                </div>
              </button>
              <div className="image-card-body">
                <div>
                  <span className="badge" data-mode={image.mode}>{modeLabels[image.mode]}</span>
                  {image.modelName ? <span className="badge model-name-badge" title="生成模型"><ModelName name={image.modelName} /></span> : null}
                  {image.templateId ? (
                    <span className="badge">{templateMap.get(image.templateId)?.name || image.templateName}</span>
                  ) : null}
                </div>
                <div className="image-prompt"><ClampText>{image.prompt}</ClampText></div>
                <small>
                  {formatDateTime(image.createdAt)}
                  {imagePixels(image) ? ` · ${imagePixels(image)}` : ""}
                  {image.taskCredits !== null ? ` · 任务消耗 ${image.taskCredits} ${creditUnit}` : ""}
                </small>
                {showImageOwner ? (
                  <span className="history-owner-badge">
                    <UserRound size={13} aria-hidden="true" />
                    {image.userName || image.userEmail || (image.userId ? "已删除用户" : "系统任务")}
                    {image.userEmail ? <small>{image.userEmail}</small> : null}
                  </span>
                ) : null}
                {image.templateId ? <small>{categoryLabels[templateMap.get(image.templateId)?.category ?? "company"]}</small> : null}
                {actionsFor(image)}
                <ActionMessage anchor={`image:${image.id}`} />
              </div>
            </article>
          )}
        />
      ) : loadFailed ? (
        <LoadFailed title="历史图片没有加载出来" note="可能是网络或服务器暂时有问题，图片没有丢。" onRetry={() => void loadImages()} />
      ) : (
        <div className="empty-state">
          <div>
            <strong>{hasFilters ? "没有匹配的历史图片" : "暂无历史图片"}</strong>
            <span>{hasFilters ? "可以换个关键词、模式或模板再试。" : "生成成功后的图片会自动进入这里。"}</span>
          </div>
        </div>
      )}

      {selectionMode ? (
        <div className="selection-bar" role="group" aria-label="批量操作">
          <span>已选 {selectedCount} 张</span>
          <button className="button" type="button" onClick={cancelSelection}>取消</button>
          <button className="button danger" type="button" onClick={() => deleteImages(selectedIds)} disabled={selectedCount === 0}>
            删除{selectedCount > 0 ? ` ${selectedCount} 张` : ""}
          </button>
        </div>
      ) : null}

      {openedImage ? (
        <ImageLightbox image={openedImage} onClose={closeImage}>
          <ClampText lines={3}>{openedImage.prompt}</ClampText>
          <small>
            <span data-mode={openedImage.mode}>{modeLabels[openedImage.mode]}</span>
            {" · "}
            {openedImage.modelName ? <><ModelName name={openedImage.modelName} />{" · "}</> : null}
            {[
              openedImage.templateId ? templateMap.get(openedImage.templateId)?.name || openedImage.templateName : "",
              formatDateTime(openedImage.createdAt),
              imagePixels(openedImage),
              openedImage.taskCredits !== null ? `任务消耗 ${openedImage.taskCredits} ${creditUnit}` : "",
              showImageOwner ? openedImage.userName || openedImage.userEmail : "",
            ].filter(Boolean).join(" · ")}
          </small>
          <ImageDuration taskId={openedImage.taskId} />
          {actionsFor(openedImage)}
          <ActionMessage anchor={`image:${openedImage.id}`} />
        </ImageLightbox>
      ) : null}
    </FeedbackProvider>
  );
}
