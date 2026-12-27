"use client";

/* eslint-disable @next/next/no-img-element */
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ClipboardEvent, DragEvent, KeyboardEvent as ReactKeyboardEvent } from "react";
import {
  Check,
  ChevronRight,
  ClipboardPaste,
  Copy,
  Download,
  FileText,
  Gauge,
  ImagePlus,
  Layers,
  MessagesSquare,
  Pencil,
  Pin,
  PinOff,
  RefreshCw,
  Save,
  Send,
  Sparkles,
  Square,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import clsx from "clsx";
import { imageSizeLabels, normalizeImageSizeOption } from "@/lib/image-options";
import type { ImageSizeOption } from "@/lib/image-options";
import type {
  GenerationMode,
  PublicConversation,
  PublicConversationMessage,
  PublicImage,
  PublicSourceImage,
  PublicTask,
  PublicTemplate,
  TemplateVariableDefinition,
} from "@/lib/types";
import { ActionMessage, FeedbackField, FeedbackProvider, FloatingFeedback, pageAnchor, useActionFeedback, useIsPending } from "@/components/action-feedback";
import type { FieldMap } from "@/components/action-feedback";
import { ApiError, apiJson, copyTextToClipboard, errorText, formatDateTime, modeLabels, progressStageLabels, statusLabels, postGeneration } from "@/components/client-api";
import { TaskTime } from "@/components/TaskTime";
import { ResponseOrder, pollIntervalMs } from "@/components/polling";
import { ImageModelPicker, QualityField, qualityLabels, useImageModels } from "@/components/image-models";
import { AreaIcon, ModelName } from "@/components/tone";
import { useAccount } from "@/components/account-context";
import { PriceSummary, SizeControls, generationParams, imageAspect, imagePixels, sizeProblem, useQuote, useTextTokens } from "@/components/generation-controls";
import { caseEntry, parseCasePrefill } from "@/lib/case-prefill";
import type { CasePrefill } from "@/lib/case-prefill";
import { ClampText } from "@/components/ui/ClampText";
import { Drawer } from "@/components/ui/Drawer";
import { LoadFailed } from "@/components/ui/LoadFailed";
import { ImageLightbox } from "@/components/ui/ImageLightbox";
import { PhoneSheet } from "@/components/ui/PhoneSheet";
import { SelectMenu } from "@/components/ui/SelectMenu";
import type { SelectMenuOption } from "@/components/ui/SelectMenu";
import { WrapInput } from "@/components/ui/WrapInput";
import { phoneLayout, useMediaQuery } from "@/components/ui/use-media-query";
import { usePageVisible } from "@/components/ui/use-page-visible";
import { fullTitle, repeatsTitle } from "@/lib/conversation-title";
import { findGenerationProblem } from "@/lib/generation-check";
import { coerceSizeOption, supportsMode } from "@/lib/model-capabilities";
import { coerceSelection } from "@/lib/pricing";
import { defaultValuesForTemplate, renderTemplatePrompt } from "@/lib/template-prompt";
import type { TemplateVariableValues } from "@/lib/template-prompt";

type WorkbenchMode = Exclude<GenerationMode, "edit_image">;
type ChatAttachmentRole = "primary" | "reference";

interface ChatImageAttachment {
  localId: string;
  file?: File;
  imageId?: string;
  preview: string;
  name: string;
  role: ChatAttachmentRole;
}

/** 窄屏时一次只显示其中一个 */
type WorkbenchView = "params" | "chat" | "list";

/** 会话里会建任务的按钮共用一把锁：提交后会滚动，双击的第二下可能落在另一张图的“再生成”上 */
const conversationSubmit = "conversation-submit";

const workbenchViews: Array<{ id: WorkbenchView; label: string }> = [
  { id: "params", label: "参数" },
  { id: "chat", label: "会话" },
  { id: "list", label: "会话列表" },
];
// 与 globals.css 中 .workbench-layout 的断点一致
const wideLayout = "(min-width: 1360px)";
const narrowLayout = "(max-width: 1023px)";

const modes: WorkbenchMode[] = ["text_to_image", "image_to_image"];
const quantityOptions = [1, 2, 4] as const;
const supportedImageMimeTypes = ["image/png", "image/jpeg", "image/webp"] as const;

function taskDisplayLabel(task: PublicTask): string {
  return task.progressStage ? progressStageLabels[task.progressStage] : statusLabels[task.status];
}

interface ConversationListResponse {
  conversations: PublicConversation[];
}

interface ConversationResponse {
  conversation: PublicConversation;
}

interface TemplateListResponse {
  templates: PublicTemplate[];
}

interface CreateTaskResponse {
  taskId: string;
  conversationId: string;
  status: string;
}

interface PromptOptimizerResponse {
  prompt: string;
}

const caseTemplateId = "case_draft";
/** 没有任务进行中，或页面在后台时的刷新间隔 */
const idleSyncMs = 2_800;

function takeCasePrefill(storageKey: string | null): CasePrefill | null {
  if (!storageKey) {
    return null;
  }
  try {
    const raw = window.sessionStorage.getItem(storageKey);
    window.sessionStorage.removeItem(storageKey);
    return parseCasePrefill(raw);
  } catch {
    return null;
  }
}

/** 带变量的案例作为临时模板显示，未保存到模板库 */
function templateFromCase(prefill: CasePrefill): PublicTemplate {
  const now = new Date().toISOString();
  return {
    id: caseTemplateId,
    ownerUserId: null,
    scope: "user",
    name: `案例：${prefill.title}`,
    category: "use_case",
    description: null,
    defaultPrompt: prefill.prompt,
    defaultNegativePrompt: prefill.negativePrompt,
    defaultSize: prefill.size,
    defaultReferenceStrength: prefill.referenceStrength ?? 0.6,
    defaultStyleStrength: prefill.styleStrength ?? 0.7,
    sourceImageId: null,
    templateVariables: prefill.templateVariables,
    createdAt: now,
    updatedAt: now,
  };
}

const defaultPromptByMode: Record<WorkbenchMode, string> = {
  text_to_image: "一张简约高级的公司产品宣传海报，白色背景，柔和自然光，科技感，留白充足",
  image_to_image: "保留主体特征，生成更高级干净的商业摄影场景，光线自然，质感清晰",
};

const missingReferenceMessage = "图生图需要参考图：请上传一张，或切换到文生图。";
/** 会话输入区有自己的提示词和图片字段；价格显示在按钮上，不需要定位 */
const chatFields: FieldMap = (field) =>
  field === "prompt" ? "chat-prompt" : field === "reference" ? "chat-reference" : field === "price" ? null : field;

/** anchor 是所点按钮的位置，反馈显示在它旁边 */
type CancelTask = (anchor: string, task: PublicTask) => Promise<void>;
type RetryTask = (anchor: string, task: PublicTask, strategy?: "same" | "low_concurrency") => Promise<void>;

function imageAnchor(image: PublicImage): string {
  return `image:${image.id}`;
}

/** 模板名由用户填写，可能很长 */
function templateMenuOptions(templates: PublicTemplate[]): SelectMenuOption[] {
  const option = (group: string) => (template: PublicTemplate) => ({ value: template.id, label: template.name, group });
  return [
    ...templates.filter((template) => template.scope === "platform").map(option("平台模板")),
    ...templates.filter((template) => template.scope !== "platform").map(option("用户模板")),
  ];
}

/** 按量计费的任务在完成前显示上限，完成后显示实际消耗 */
function taskPriceLabel(task: PublicTask, unit: string): string {
  if (!task.creditsCharged) {
    return "";
  }
  const label = !task.usagePriced ? "消耗" : task.status === "succeeded" ? "实际消耗" : "预计最多";
  return `${label} ${task.creditsCharged} ${unit}`;
}

function missingTemplateVariables(template: PublicTemplate, values: TemplateVariableValues): TemplateVariableDefinition[] {
  return template.templateVariables.filter((variable) => variable.required && !values[variable.key]?.trim());
}

function improvePromptText(value: string, template: PublicTemplate | null, sizeLabel: string): string {
  const promptText = value.trim();
  const additions = [
    `目标规格：${sizeLabel}`,
    "画面要求：主体明确，构图稳定，光线自然，材质清晰，商业摄影质感，高级但不杂乱。",
    "输出要求：避免乱码文字、畸形结构、低清晰度、廉价促销感；如果需要标题区，请预留干净留白。",
  ];
  if (template?.name) {
    additions.unshift(`生产模板：${template.name}`);
  }
  return [promptText, ...additions].filter(Boolean).join("\n");
}

function inferSourceImagePurpose(file: File): string {
  const name = file.name.toLowerCase();
  if (/(logo|标志|商标|icon|头像)/i.test(name)) {
    return "Logo / 品牌图";
  }
  if (/(person|portrait|people|model|人物|人像|模特)/i.test(name)) {
    return "人物图";
  }
  if (/(poster|cover|banner|海报|封面|首图)/i.test(name)) {
    return "海报 / 封面图";
  }
  if (/(product|sku|goods|item|商品|产品|主图)/i.test(name)) {
    return "产品图";
  }
  return "参考图";
}

function isSupportedImageMimeType(type: string): boolean {
  return supportedImageMimeTypes.includes(type as (typeof supportedImageMimeTypes)[number]);
}

function imageExtensionFromMimeType(type: string): string {
  if (type === "image/jpeg") return "jpg";
  if (type === "image/webp") return "webp";
  return "png";
}

function makeClipboardImageFile(blob: Blob, prefix: string, index = 0): File | null {
  const type = blob.type || "image/png";
  if (!isSupportedImageMimeType(type)) {
    return null;
  }
  const extension = imageExtensionFromMimeType(type);
  return new File([blob], `${prefix}-${Date.now()}-${index}.${extension}`, { type });
}

async function imageFileFromUrl(url: string, prefix: string, index = 0): Promise<File | null> {
  if (!url) return null;
  if (!url.startsWith("data:image/") && !/^https?:\/\//i.test(url)) {
    return null;
  }

  try {
    const response = await fetch(url);
    if (!response.ok) return null;
    const blob = await response.blob();
    return makeClipboardImageFile(blob, prefix, index);
  } catch {
    return null;
  }
}

async function imageFilesFromHtml(html: string, prefix: string): Promise<File[]> {
  if (!html.trim()) return [];
  const doc = new DOMParser().parseFromString(html, "text/html");
  const urls = Array.from(doc.querySelectorAll("img"))
    .flatMap((img) => [img.getAttribute("src"), img.getAttribute("data-src"), img.getAttribute("currentSrc")])
    .filter((url): url is string => Boolean(url));

  const files = await Promise.all(urls.map((url, index) => imageFileFromUrl(url, prefix, index)));
  return files.filter((file): file is File => file !== null);
}

async function imageFilesFromPlainText(text: string, prefix: string): Promise<File[]> {
  const value = text.trim();
  if (!value) return [];
  const file = await imageFileFromUrl(value, prefix);
  return file ? [file] : [];
}

function imageFilesFromDataTransfer(dataTransfer: DataTransfer): File[] {
  const itemFiles = Array.from(dataTransfer.items ?? [])
    .map((item) => (item.kind === "file" ? item.getAsFile() : null))
    .filter((file): file is File => file !== null && file.type.startsWith("image/"));
  if (itemFiles.length > 0) {
    return itemFiles;
  }
  return Array.from(dataTransfer.files ?? []).filter((file) => file.type.startsWith("image/"));
}

async function imageFilesFromClipboardData(clipboardData: DataTransfer, prefix: string): Promise<File[]> {
  const directFiles = imageFilesFromDataTransfer(clipboardData);
  if (directFiles.length > 0) {
    return directFiles;
  }

  const htmlFiles = await imageFilesFromHtml(clipboardData.getData("text/html"), prefix);
  if (htmlFiles.length > 0) {
    return htmlFiles;
  }

  return imageFilesFromPlainText(clipboardData.getData("text/plain"), prefix);
}

async function readClipboardImageFiles(prefix: string): Promise<File[]> {
  const files: File[] = [];

  if (navigator.clipboard?.read) {
    const clipboardItems = await navigator.clipboard.read();
    for (const item of clipboardItems) {
      const imageType = item.types.find((type) => type.startsWith("image/"));
      if (imageType) {
        const file = makeClipboardImageFile(await item.getType(imageType), prefix, files.length);
        if (file) files.push(file);
        continue;
      }

      if (item.types.includes("text/html")) {
        const html = await (await item.getType("text/html")).text();
        files.push(...await imageFilesFromHtml(html, prefix));
        continue;
      }

      if (item.types.includes("text/plain")) {
        const text = await (await item.getType("text/plain")).text();
        files.push(...await imageFilesFromPlainText(text, prefix));
      }
    }
  }

  if (files.length === 0 && navigator.clipboard?.readText) {
    files.push(...await imageFilesFromPlainText(await navigator.clipboard.readText(), prefix));
  }

  return files;
}

export function WorkbenchClient() {
  const [mode, setMode] = useState<WorkbenchMode>("text_to_image");
  const [prompt, setPrompt] = useState(defaultPromptByMode.text_to_image);
  const [negativePrompt, setNegativePrompt] = useState("低清晰度，模糊，变形，多余文字");
  const [size, setSize] = useState<ImageSizeOption>("auto");
  const [resolution, setResolution] = useState("auto");
  const [quality, setQuality] = useState("");
  const [quantity, setQuantity] = useState<(typeof quantityOptions)[number]>(1);
  const [templateId, setTemplateId] = useState("");
  const [templateVariableValues, setTemplateVariableValues] = useState<TemplateVariableValues>({});
  const [referenceStrength, setReferenceStrength] = useState(0.6);
  const [styleStrength, setStyleStrength] = useState(0.7);
  const [sourceFiles, setSourceFiles] = useState<File[]>([]);
  const [sourceImageIds, setSourceImageIds] = useState<string[]>([]);
  const [sourcePreviews, setSourcePreviews] = useState<string[]>([]);
  const [isDraggingSourceImage, setIsDraggingSourceImage] = useState(false);
  const [conversations, setConversations] = useState<PublicConversation[]>([]);
  const [activeConversationId, setActiveConversationId] = useState<string | null>(null);
  const [activeConversation, setActiveConversation] = useState<PublicConversation | null>(null);
  const [selectedImageId, setSelectedImageId] = useState<string | null>(null);
  const [chatPrompt, setChatPrompt] = useState("");
  const [chatAttachments, setChatAttachments] = useState<ChatImageAttachment[]>([]);
  const [isDraggingChatSourceImage, setIsDraggingChatSourceImage] = useState(false);
  const [fixedPromptDraft, setFixedPromptDraft] = useState("");
  const [fixedPromptEditorOpen, setFixedPromptEditorOpen] = useState(false);
  const [fixedPromptSaving, setFixedPromptSaving] = useState(false);
  const [templates, setTemplates] = useState<PublicTemplate[]>([]);
  /** 从其他页面进入时要使用的模式；等模型列表加载后再确认有模型支持 */
  const [entryMode, setEntryMode] = useState<WorkbenchMode | null>(null);
  const [caseNotice, setCaseNotice] = useState("");
  const [referenceHint, setReferenceHint] = useState(false);
  const [modelNotice, setModelNotice] = useState("");
  const [caseTemplate, setCaseTemplate] = useState<PublicTemplate | null>(null);
  const [syncError, setSyncError] = useState("");
  /** 会话列表读到过一次。在这之前列表是空的，不代表没有会话 */
  const [listLoaded, setListLoaded] = useState(false);
  const [view, setView] = useState<WorkbenchView>("params");
  const [listOpen, setListOpen] = useState(false);
  const isWide = useMediaQuery(wideLayout);
  const isNarrow = useMediaQuery(narrowLayout);
  const layoutRef = useRef<HTMLElement | null>(null);
  const isPhone = useMediaQuery(phoneLayout);
  const { perform, report, reportError, reportProblem, state: feedbackState } = useActionFeedback();
  const busy = feedbackState.pending.has("generate");
  const promptOptimizing = feedbackState.pending.has("optimize");
  const chatBusy = feedbackState.pending.has("chat");
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const chatAttachmentsRef = useRef<ChatImageAttachment[]>([]);
  const imageModels = useImageModels();
  const { selectedModel, findModelForMode, resolveModel, selectModel } = imageModels;
  const capabilities = selectedModel?.capabilities ?? null;
  const availableModes = modes.filter((item) => !capabilities || supportsMode(item, capabilities));
  const editModel = findModelForMode("image_to_image");
  const referenceLimit = Math.min(4, editModel?.capabilities.maxReferenceImages ?? 4);
  const chatImageLimit = Math.min(5, capabilities?.maxReferenceImages ?? 5);
  const canEditImages = Boolean(capabilities?.imageEdit);

  const selectedTemplate = useMemo(
    () => [...templates, ...(caseTemplate ? [caseTemplate] : [])].find((template) => template.id === templateId) ?? null,
    [caseTemplate, templateId, templates],
  );
  const templateOptions = useMemo(() => templateMenuOptions(templates), [templates]);
  const selectedTemplateMissingVariables = selectedTemplate
    ? missingTemplateVariables(selectedTemplate, templateVariableValues)
    : [];
  const { checkAccount, refreshAccount } = useAccount();
  const uploadedReferenceCount = mode === "text_to_image" ? 0 : Math.max(sourceFiles.length, sourceImageIds.length);
  const textTokens = useTextTokens(selectedModel, { mode, prompt, negativePrompt, referenceStrength, styleStrength });
  const quote = useQuote(selectedModel, {
    size, resolution, quality: quality || null, quantity, referenceCount: uploadedReferenceCount, textTokens,
  });
  const chatReferenceCount = chatAttachments.length + (chatAttachments.some((item) => item.role === "primary") ? 0 : 1);
  const chatText = {
    mode: "image_to_image" as const, prompt: chatPrompt, negativePrompt, referenceStrength, styleStrength,
    fixedPrompt: activeConversation?.fixedPromptEnabled ? activeConversation.fixedPrompt : null,
    hasExtraReferences: chatAttachments.some((item) => item.role === "reference"),
  };
  const chatQuote = useQuote(selectedModel, {
    size, resolution, quality: quality || null, quantity: 1, referenceCount: chatReferenceCount,
    textTokens: useTextTokens(selectedModel, chatText),
  });
  const sourceImagePurposeLabels =
    sourceFiles.length > 0
      ? sourceFiles.map(inferSourceImagePurpose)
      : sourceImageIds.length > 0
      ? ["历史图片"]
      : [];
  const activeFixedPromptEnabled = Boolean(activeConversation?.fixedPromptEnabled && activeConversation.fixedPrompt);
  const hasChatPrimaryAttachment = chatAttachments.some((attachment) => attachment.role === "primary");
  const activeConversationPromptKey = activeConversation?.id ?? "";
  const activeConversationFixedPrompt = activeConversation?.fixedPrompt ?? "";

  // 当前打开的会话，供响应返回时核对；提交后界面更新早于任何响应
  const activeIdRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    activeIdRef.current = activeConversationId;
  }, [activeConversationId]);
  const [listOrder] = useState(() => new ResponseOrder());
  const [activeOrder] = useState(() => new ResponseOrder());
  const [syncOrder] = useState(() => new ResponseOrder());

  const clearChatSourceImage = useCallback((): void => {
    setChatAttachments((prev) => {
      prev.forEach((attachment) => {
        if (attachment.preview.startsWith("blob:")) URL.revokeObjectURL(attachment.preview);
      });
      return [];
    });
  }, []);

  const refreshConversations = useCallback(async () => {
    const order = listOrder.next();
    const payload = await apiJson<ConversationListResponse>("/api/conversations?limit=24");
    if (!listOrder.accept(order)) {
      return;
    }
    setConversations(payload.conversations);
    setListLoaded(true);
    setActiveConversationId((current) => current ?? payload.conversations[0]?.id ?? null);
  }, [listOrder]);

  const refreshActiveConversation = useCallback(async (conversationId: string | null = activeConversationId) => {
    const order = activeOrder.next();
    if (!conversationId) {
      activeOrder.accept(order);
      setActiveConversation(null);
      return;
    }

    const conversation = await apiJson<ConversationResponse>(`/api/conversations/${conversationId}`)
      .then((payload) => payload.conversation)
      .catch((caught: unknown) => {
        if (caught instanceof ApiError && (caught.status === 403 || caught.status === 404)) {
          return null;
        }
        throw caught;
      });
    // 期间可能已经切到别的会话，或更晚发出的请求先回来了
    if (activeIdRef.current !== conversationId || !activeOrder.accept(order)) {
      return;
    }
    setActiveConversation(conversation);
    if (!conversation) {
      // 已在别的标签页或设备上删除：清空后，列表刷新时会自动打开第一个会话
      setActiveConversationId(null);
      setSelectedImageId(null);
      clearChatSourceImage();
      report({ anchor: pageAnchor, tone: "success", text: "原来的会话已被删除。" });
    }
  }, [activeConversationId, activeOrder, clearChatSourceImage, report]);

  useEffect(() => {
    apiJson<TemplateListResponse>("/api/templates")
      .then((payload) => setTemplates(payload.templates))
      .catch((caught: unknown) => reportError(pageAnchor, caught, "模板列表加载失败"));
  }, [reportError]);

  /** 后台同步，不是用户操作：失败时在列表上方和会话输入区提示，恢复后自动消失 */
  const syncConversations = useCallback(async (conversationId?: string): Promise<void> => {
    const order = syncOrder.next();
    let problem = "";
    try {
      await Promise.all([refreshConversations(), refreshActiveConversation(conversationId)]);
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        void checkAccount(); // 登录已失效：外壳在页面顶部提示，不跳走，写了一半的提示词还在
      } else {
        problem = errorText(caught, "会话没有刷新出来");
      }
    }
    if (syncOrder.accept(order)) {
      setSyncError(problem);
    }
  }, [checkAccount, refreshActiveConversation, refreshConversations, syncOrder]);

  // 有任务进行中时刷新得勤一些：结果早点出现，“已用时”也不会比最终的用时多走太久。
  // 页面在后台时不加速；回到前台时这个 effect 会重新执行，立即同步一次
  const pageVisible = usePageVisible();
  const hasRunningTask = [...(activeConversation?.tasks ?? []), ...conversations.map((conversation) => conversation.latestTask)]
    .some((task) => task?.status === "queued" || task?.status === "processing");
  useEffect(() => {
    void syncConversations();
    const timer = window.setInterval(() => void syncConversations(), hasRunningTask && pageVisible ? pollIntervalMs : idleSyncMs);
    return () => window.clearInterval(timer);
  }, [hasRunningTask, pageVisible, syncConversations]);

  useEffect(() => {
    if (!activeConversationPromptKey) {
      setFixedPromptDraft("");
      setFixedPromptEditorOpen(false);
      return;
    }
    setFixedPromptDraft(activeConversationFixedPrompt);
    setFixedPromptEditorOpen(false);
  }, [activeConversationPromptKey, activeConversationFixedPrompt]);

  useEffect(() => {
    const params = new URLSearchParams(window.location.search);
    const casePromptKey = params.get("casePromptKey");
    const prefill = takeCasePrefill(casePromptKey);
    if (prefill) {
      const template = prefill.templateVariables.length > 0 ? templateFromCase(prefill) : null;
      const entry = caseEntry(prefill);
      setMode(entry.mode);
      setEntryMode(entry.mode);
      setCaseTemplate(template);
      setTemplateId(template?.id ?? "");
      setTemplateVariableValues(entry.variableValues);
      setPrompt(entry.prompt);
      if (prefill.negativePrompt !== null) setNegativePrompt(prefill.negativePrompt);
      if (prefill.referenceStrength !== null) setReferenceStrength(prefill.referenceStrength);
      if (prefill.styleStrength !== null) setStyleStrength(prefill.styleStrength);
      setSourceFiles([]);
      setSourceImageIds([]);
      setSourcePreviews([]);
      setQuantity(1);
      setSize(prefill.size);
      setReferenceHint(entry.referenceHint);
      setCaseNotice(entry.notice);
      window.history.replaceState(null, "", window.location.pathname);
      return;
    }

    const nextMode = params.get("mode");
    const nextSourceImageId = params.get("sourceImageId");
    const normalizedMode = nextMode === "edit_image" ? "image_to_image" : nextMode;
    if (normalizedMode && modes.includes(normalizedMode as WorkbenchMode)) {
      setMode(normalizedMode as WorkbenchMode);
      setPrompt(defaultPromptByMode[normalizedMode as WorkbenchMode]);
    } else if (nextSourceImageId) {
      setMode("image_to_image");
      setPrompt(defaultPromptByMode.image_to_image);
    }
    if (nextSourceImageId || normalizedMode === "image_to_image") {
      setEntryMode("image_to_image");
    }
    if (nextSourceImageId) {
      setSourceImageIds([nextSourceImageId]);
      setSourcePreviews([]);
      apiJson<{ image: PublicImage }>(`/api/images/${encodeURIComponent(nextSourceImageId)}`)
        .then(({ image }) => setSourcePreviews((current) => (current.length === 0 ? [image.url] : current)))
        .catch(() => {
          setSourceImageIds((current) => (current[0] === nextSourceImageId ? [] : current));
          report({ anchor: "reference", tone: "error", text: "这张历史图片已不存在或无法访问，请重新选择参考图。", field: "reference" });
        });
    }
  }, [report]);

  function switchMode(nextMode: WorkbenchMode): void {
    setMode(nextMode);
    setPrompt((current) => (current === defaultPromptByMode[mode] ? defaultPromptByMode[nextMode] : current));
    report(null);
  }

  // 切换模型后，把已选参数收敛到新模型支持的范围。
  useEffect(() => {
    if (!capabilities) {
      return;
    }
    setMode((current) =>
      supportsMode(current, capabilities) ? current : capabilities.textToImage ? "text_to_image" : "image_to_image",
    );
  }, [capabilities]);

  // 价格规则可能不允许“自动”画质或尺寸，因此连同价格一起收敛。
  useEffect(() => {
    if (!selectedModel || sizeProblem(selectedModel, resolution)) {
      return; // 正在输入自定义尺寸时不要打断
    }
    const next = coerceSelection(selectedModel.price, selectedModel.capabilities, { size, resolution, quality });
    setSize(next.size);
    setResolution(next.resolution);
    setQuality(next.quality);
  }, [quality, resolution, selectedModel, size]);

  /** 进入某个模式；当前模型不支持时自动换成第一个支持的模型 */
  const enterMode = useCallback((nextMode: WorkbenchMode): boolean => {
    const target = findModelForMode(nextMode);
    if (!target) {
      report({ anchor: "model", tone: "error", text: `当前没有支持${modeLabels[nextMode]}的模型，请联系管理员添加。`, field: "model" });
      return false;
    }
    if (target.id !== selectedModel?.id) {
      selectModel(target.id);
      setModelNotice(`原来的模型不支持${modeLabels[nextMode]}，已切换到「${target.label}」。`);
    }
    setMode(nextMode);
    return true;
  }, [findModelForMode, report, selectModel, selectedModel?.id]);

  // 从案例或历史记录进入时，模型列表可能还没加载完，加载后再切换。
  useEffect(() => {
    if (entryMode && selectedModel) {
      setEntryMode(null);
      enterMode(entryMode);
    }
  }, [enterMode, entryMode, selectedModel]);

  function applyTemplate(nextTemplateId: string): void {
    setTemplateId(nextTemplateId);
    const template = [...templates, ...(caseTemplate ? [caseTemplate] : [])].find((item) => item.id === nextTemplateId);
    if (!template) {
      setTemplateVariableValues({});
      return;
    }
    const nextValues = defaultValuesForTemplate(template);
    setTemplateVariableValues(nextValues);
    setPrompt(renderTemplatePrompt(template, nextValues));
    setNegativePrompt(template.defaultNegativePrompt ?? "");
    setSize(capabilities ? coerceSizeOption(template.defaultSize, capabilities) : normalizeImageSizeOption(template.defaultSize));
    setReferenceStrength(template.defaultReferenceStrength);
    setStyleStrength(template.defaultStyleStrength);
    if (template.sourceImageId) {
      setSourceFiles([]);
      setSourceImageIds([template.sourceImageId]);
      setSourcePreviews([]);
    }
  }

  function updateTemplateVariable(variable: TemplateVariableDefinition, value: string): void {
    if (!selectedTemplate) {
      return;
    }
    setTemplateVariableValues((current) => {
      const nextValues = { ...current, [variable.key]: value };
      setPrompt(renderTemplatePrompt(selectedTemplate, nextValues));
      return nextValues;
    });
  }

  async function optimizePrompt(): Promise<void> {
    if (!prompt.trim()) {
      reportProblem("optimize", { field: "prompt", message: "先选择模板或填写一句基础描述，再优化提示词。" });
      return;
    }
    await perform("optimize", { pending: "正在用 AI 优化提示词...", failure: "AI 优化失败，已先使用本地规则优化。" }, async () => {
      const payload = await apiJson<PromptOptimizerResponse>("/api/prompt-optimizer", {
        method: "POST",
        body: JSON.stringify({
          prompt,
          mode,
          sizeLabel: imageSizeLabels[size],
          templateName: selectedTemplate?.name ?? null,
          templateDescription: selectedTemplate?.description ?? null,
          variables: templateVariableValues,
        }),
      }).catch((caught: unknown) => {
        setPrompt(improvePromptText(prompt, selectedTemplate, imageSizeLabels[size]));
        throw new Error(`${errorText(caught, "AI 优化没有成功")}。已先使用本地规则优化。`);
      });
      setPrompt(payload.prompt);
      return "AI 已优化提示词。";
    });
  }

  function reportReference(tone: "error" | "success", text: string): void {
    report({ anchor: "reference", tone, text, field: "reference" });
  }

  function reportChatReference(tone: "error" | "success", text: string): void {
    report({ anchor: "chat-reference", tone, text, field: "chat-reference" });
  }

  function isSupportedImageFile(file: File): boolean {
    return isSupportedImageMimeType(file.type);
  }

  /** 添加参考图；文生图模式下会切换到图生图 */
  function handleFilesChange(files: FileList | File[] | null): void {
    if (!files || files.length === 0) return;
    const validFiles = Array.from(files).filter((f) => isSupportedImageFile(f));
    if (validFiles.length === 0) {
      reportReference("error", "仅支持 PNG、JPG 或 WEBP 图片");
      return;
    }
    if (mode === "text_to_image" && !enterMode("image_to_image")) {
      return;
    }
    const remaining = Math.max(0, referenceLimit - sourceFiles.length);
    const toAdd = validFiles.slice(0, remaining);
    if (validFiles.length > remaining) {
      reportReference("error", `当前模型最多使用 ${referenceLimit} 张参考图，这次添加了 ${remaining} 张`);
    } else {
      reportReference("success", "已添加参考图，将按图生图生成。");
    }
    setSourceFiles((prev) => [...prev, ...toAdd]);
    setSourceImageIds([]);
    // 之前选的是历史图片时，新上传的图片会取代它
    setSourcePreviews((prev) => [...(sourceFiles.length > 0 ? prev : []), ...toAdd.map((f) => URL.createObjectURL(f))]);
  }

  function removeSourceFile(index: number): void {
    setSourceFiles((prev) => prev.filter((_, i) => i !== index));
    setSourcePreviews((prev) => {
      const url = prev[index];
      if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
      return prev.filter((_, i) => i !== index);
    });
    setSourceImageIds((prev) => prev.filter((_, i) => i !== index));
  }

  function handleChatSourceFilesChange(files: FileList | File[] | null): void {
    if (!files) return;
    const validFiles = Array.from(files).filter((f) => isSupportedImageFile(f));
    if (validFiles.length === 0) {
      reportChatReference("error", "仅支持 PNG、JPG 或 WEBP 图片");
      return;
    }
    const remaining = Math.max(0, chatImageLimit - chatAttachments.length);
    const toAdd = validFiles.slice(0, remaining);
    if (toAdd.length === 0) {
      reportChatReference("error", `当前模型本次最多添加 ${chatImageLimit} 张图片`);
      return;
    }
    setChatAttachments((prev) => {
      const hasPrimary = prev.some((attachment) => attachment.role === "primary");
      return [
        ...prev,
        ...toAdd.map((file, index) => ({
          localId: `chat_${Date.now()}_${index}_${Math.random().toString(16).slice(2)}`,
          file,
          preview: URL.createObjectURL(file),
          name: file.name,
          role: !hasPrimary && index === 0 ? "primary" as const : "reference" as const,
        })),
      ];
    });
    reportChatReference("success", "已添加会话图片，可切换主图或参考图角色。");
  }

  function removeChatAttachment(localId: string): void {
    setChatAttachments((prev) => {
      const removed = prev.find((attachment) => attachment.localId === localId);
      if (removed?.preview.startsWith("blob:")) URL.revokeObjectURL(removed.preview);
      const next = prev.filter((attachment) => attachment.localId !== localId);
      if (removed?.role === "primary" && next.length > 0 && !next.some((attachment) => attachment.role === "primary")) {
        const [first, ...rest] = next;
        return [{ ...first, role: "primary" as const }, ...rest];
      }
      return next;
    });
  }

  function setChatAttachmentRole(localId: string, role: ChatAttachmentRole): void {
    setChatAttachments((prev) =>
      prev.map((attachment) => {
        if (role === "primary") {
          return {
            ...attachment,
            role: attachment.localId === localId ? "primary" : "reference",
          };
        }
        if (attachment.localId !== localId) {
          return attachment;
        }
        return { ...attachment, role };
      }),
    );
  }

  function getValidImageFiles(files: FileList | File[] | null): File[] {
    if (!files) return [];
    return Array.from(files).filter((file) => file.type.startsWith("image/"));
  }

  function handleSourceDrop(event: DragEvent<HTMLElement>): void {
    event.preventDefault();
    setIsDraggingSourceImage(false);
    const files = getValidImageFiles(event.dataTransfer.files);
    if (files.length === 0) {
      reportReference("error", "请拖入 PNG、JPG 或 WEBP 图片");
      return;
    }
    handleFilesChange(files);
  }

  function handleSourceDragOver(event: DragEvent<HTMLElement>): void {
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setIsDraggingSourceImage(true);
  }

  async function handleSourcePaste(event: ClipboardEvent<HTMLElement>): Promise<void> {
    const clipboardData = event.clipboardData;
    const files = await imageFilesFromClipboardData(clipboardData, "clipboard-image");
    if (files.length === 0) return;
    event.preventDefault();
    handleFilesChange(files);
  }

  function handleChatSourceDrop(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    setIsDraggingChatSourceImage(false);
    const files = getValidImageFiles(event.dataTransfer.files);
    if (files.length === 0) {
      reportChatReference("error", "请拖入 PNG、JPG 或 WEBP 图片");
      return;
    }
    handleChatSourceFilesChange(files);
  }

  function handleChatSourceDragOver(event: DragEvent<HTMLDivElement>): void {
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    setIsDraggingChatSourceImage(true);
  }

  async function handleChatSourcePaste(event: ClipboardEvent<HTMLDivElement>): Promise<void> {
    const clipboardData = event.clipboardData;
    const files = await imageFilesFromClipboardData(clipboardData, "chat-reference");
    if (files.length === 0) return;
    event.preventDefault();
    handleChatSourceFilesChange(files);
  }

  async function handlePasteImage(): Promise<void> {
    if (!navigator.clipboard?.read) {
      reportReference("error", "当前浏览器不支持读取剪贴板图片，请使用拖拽或选择文件上传");
      return;
    }

    try {
      const files = await readClipboardImageFiles("clipboard-image");
      if (files.length > 0) {
        handleFilesChange(files);
        return;
      }
      reportReference("error", "未识别到可用图片。请直接按 ⌘V 粘贴到上传区域，或把图片拖进来。");
    } catch {
      reportReference("error", "读取剪贴板失败，请确认浏览器权限，或改用拖拽/选择文件上传");
    }
  }

  async function handlePasteChatSourceImage(): Promise<void> {
    if (!navigator.clipboard?.read) {
      reportChatReference("error", "当前浏览器不支持读取剪贴板图片，请使用拖拽或选择文件上传");
      return;
    }

    try {
      const files = await readClipboardImageFiles("chat-reference");
      if (files.length > 0) {
        handleChatSourceFilesChange(files);
        return;
      }
      reportChatReference("error", "未识别到可用图片。请直接按 ⌘V 粘贴到会话输入区，或把图片拖进来。");
    } catch {
      reportChatReference("error", "读取剪贴板失败，请确认浏览器权限，或改用拖拽/选择文件上传");
    }
  }

  useEffect(() => {
    return () => {
      sourcePreviews.forEach((url) => {
        if (url.startsWith("blob:")) URL.revokeObjectURL(url);
      });
    };
  }, [sourcePreviews]);

  useEffect(() => {
    chatAttachmentsRef.current = chatAttachments;
  }, [chatAttachments]);

  useEffect(() => {
    return () => {
      chatAttachmentsRef.current.forEach((attachment) => {
        if (attachment.preview.startsWith("blob:")) URL.revokeObjectURL(attachment.preview);
      });
    };
  }, []);

  async function uploadImageFile(file: File): Promise<{ imageId: string; url: string }> {
    if (imageModels.maxUploadMb && file.size > imageModels.maxUploadMb * 1024 * 1024) {
      throw new Error(`参考图「${file.name}」过大，单张不能超过 ${imageModels.maxUploadMb} MB`);
    }
    const formData = new FormData();
    formData.append("image", file);
    return apiJson<{ imageId: string; url: string }>("/api/source-images", {
      method: "POST",
      body: formData,
    });
  }

  async function uploadSourceIfNeeded(): Promise<{ primaryId: string | null; allIds: string[] }> {
    if (mode === "text_to_image") {
      return { primaryId: null, allIds: [] };
    }
    if (sourceImageIds.length > 0) {
      return { primaryId: sourceImageIds[0] ?? null, allIds: sourceImageIds };
    }
    if (sourceFiles.length === 0) {
      throw new Error(missingReferenceMessage);
    }
    const uploadedIds = await Promise.all(
      sourceFiles.map(async (file) => {
        const payload = await uploadImageFile(file);
        return payload.imageId;
      }),
    );
    setSourceImageIds(uploadedIds);
    return { primaryId: uploadedIds[0] ?? null, allIds: uploadedIds };
  }

  async function uploadChatSourceIfNeeded(): Promise<{ primaryId: string | null; referenceIds: string[] }> {
    if (chatAttachments.length === 0) {
      return { primaryId: null, referenceIds: [] };
    }

    const uploadedAttachments = await Promise.all(
      chatAttachments.map(async (attachment) => {
        if (attachment.imageId || !attachment.file) {
          return attachment;
        }
        const payload = await uploadImageFile(attachment.file);
        return {
          ...attachment,
          imageId: payload.imageId,
          preview: payload.url,
          file: undefined,
        };
      }),
    );

    setChatAttachments(uploadedAttachments);
    const primaryId = uploadedAttachments.find((attachment) => attachment.role === "primary")?.imageId ?? null;
    return {
      primaryId,
      referenceIds: uploadedAttachments
        .filter((attachment) => attachment.role === "reference")
        .map((attachment) => attachment.imageId)
        .filter((id): id is string => Boolean(id)),
    };
  }

  async function submitTask(): Promise<void> {
    const problem = findGenerationProblem({
      model: selectedModel, modelsLoaded: imageModels.loaded, mode, prompt, referenceCount: uploadedReferenceCount,
      missingReference: missingReferenceMessage, missingVariables: selectedTemplateMissingVariables, resolution, quote,
    });
    if (problem) {
      reportProblem("generate", problem);
      return;
    }

    await perform("generate", { pending: "正在提交...", failure: "提交失败，请重试。", fields: (field) => field }, async () => {
      const { primaryId: resolvedSourceImageId, allIds: resolvedAllIds } = await uploadSourceIfNeeded();
      const created = await postGeneration<CreateTaskResponse>("/api/generation-tasks", {
        mode,
        prompt,
        negativePrompt,
        ...generationParams(selectedModel, {
          size, resolution, quality, quantity, referenceCount: mode === "text_to_image" ? 0 : resolvedAllIds.length,
          text: { mode, prompt, negativePrompt, referenceStrength, styleStrength },
        }),
        quantity,
        templateId: templateId && templateId !== caseTemplateId ? templateId : null,
        sourceImageId: resolvedSourceImageId,
        sourceImageIds: resolvedAllIds.length > 1 ? resolvedAllIds : undefined,
        referenceStrength,
        styleStrength,
      });

      setActiveConversationId(created.conversationId);
      setSelectedImageId(null);
      setCaseNotice("");
      setView("chat");
      // 任务已创建：之后刷新会话失败不算提交失败，否则用户会重复提交
      void syncConversations(created.conversationId);
      return "已提交，生成进度和结果会显示在会话窗口。";
    });
    refreshAccount();
  }

  // 任务状态变化（提交、完成、失败、停止）后刷新额度和余额
  const taskStatusKey = (activeConversation?.tasks ?? []).map((task) => `${task.id}:${task.status}`).join();
  useEffect(() => {
    void checkAccount();
  }, [checkAccount, taskStatusKey]);

  async function copyPrompt(value: string): Promise<void> {
    try {
      await copyTextToClipboard(value);
      report({ anchor: pageAnchor, tone: "success", text: "prompt 已复制。" });
    } catch (caught) {
      reportError(pageAnchor, caught, "复制失败，请手动复制。");
    }
  }

  async function regenerateFromImage(image: PublicImage): Promise<void> {
    const nextMode = image.mode === "edit_image" ? "image_to_image" : image.mode;
    const model = resolveModel(image.modelId, nextMode);
    setSelectedImageId(image.id);
    await perform(imageAnchor(image), { pending: "正在提交...", failure: "再生成没有提交成功", lock: conversationSubmit }, async () => {
      await postGeneration("/api/generation-tasks", {
        mode: nextMode,
        prompt: image.prompt,
        negativePrompt,
        ...generationParams(model, {
          size: image.size, resolution: image.resolution, quality: image.quality, quantity: 1,
          referenceCount: nextMode === "text_to_image" ? 0 : 1,
          text: { mode: nextMode, prompt: image.prompt, negativePrompt, referenceStrength, styleStrength },
        }),
        quantity: 1,
        templateId: image.templateId,
        sourceImageId: image.mode === "text_to_image" ? null : image.id,
        conversationId: activeConversationId,
        referenceStrength,
        styleStrength,
        applyFixedPrompt: false,
      });
      void syncConversations();
      return "已基于历史参数再次提交，结果会出现在会话末尾。";
    });
    refreshAccount();
  }

  async function retryTask(anchor: string, task: PublicTask, strategy: "same" | "low_concurrency" = "same"): Promise<void> {
    const nextMode = task.mode === "edit_image" ? "image_to_image" : task.mode;
    const model = resolveModel(task.modelId, nextMode);
    if (task.sourceImageId) {
      setSelectedImageId(task.sourceImageId);
    }

    await perform(anchor, { pending: "正在重新提交...", failure: "重试没有提交成功", lock: conversationSubmit }, async () => {
      const created = await postGeneration<CreateTaskResponse>("/api/generation-tasks", {
        mode: nextMode,
        prompt: task.prompt,
        negativePrompt: task.negativePrompt,
        ...generationParams(model, {
          size: task.size, resolution: task.resolution, quality: task.quality, quantity: task.quantity,
          referenceCount: task.sourceImageId ? 1 : 0,
          text: {
            mode: nextMode, prompt: task.prompt, negativePrompt: task.negativePrompt,
            referenceStrength: task.referenceStrength, styleStrength: task.styleStrength,
          },
        }),
        quantity: task.quantity,
        requestedConcurrency: strategy === "low_concurrency" ? 1 : task.requestedConcurrency,
        templateId: task.templateId,
        sourceImageId: task.sourceImageId,
        conversationId: task.conversationId ?? activeConversationId,
        referenceStrength: task.referenceStrength,
        styleStrength: task.styleStrength,
        applyFixedPrompt: false,
      });
      setActiveConversationId(created.conversationId);
      void syncConversations(created.conversationId);
      return strategy === "low_concurrency" ? "已使用低并发重新提交，结果会出现在会话末尾。" : "已重新提交，结果会出现在会话末尾。";
    });
    refreshAccount();
  }

  function editWithImage(image: PublicImage): void {
    setView("params");
    if (!enterMode("image_to_image")) {
      return;
    }
    setSourceFiles([]);
    setSourceImageIds([image.id]);
    setSelectedImageId(image.id);
    setSourcePreviews([image.url]);
    setPrompt(defaultPromptByMode.image_to_image);
    reportReference("success", "已把这张图设为参考图，修改提示词后点击生成。");
  }

  async function saveImageAsTemplate(image: PublicImage): Promise<void> {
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
          description: "从历史图片保存的用户模板",
        }),
      });
      const payload = await apiJson<TemplateListResponse>("/api/templates");
      setTemplates(payload.templates);
      report({ anchor: pageAnchor, tone: "success", text: "已保存为用户模板。" });
    } catch (caught) {
      reportError(pageAnchor, caught, "保存模板失败");
    }
  }

  async function saveConversationFixedPrompt(enabled: boolean): Promise<void> {
    if (!activeConversationId) {
      report({ anchor: pageAnchor, tone: "error", text: "请先打开一个会话" });
      return;
    }
    if (enabled && !fixedPromptDraft.trim()) {
      report({ anchor: "fixed-prompt", tone: "error", text: "请输入会话固定提示词", field: "fixed-prompt" });
      return;
    }

    setFixedPromptSaving(true);
    const order = activeOrder.next();
    try {
      const payload = await apiJson<ConversationResponse>(`/api/conversations/${activeConversationId}`, {
        method: "PATCH",
        body: JSON.stringify({
          enabled,
          fixedPrompt: enabled ? fixedPromptDraft : activeConversation?.fixedPrompt ?? fixedPromptDraft,
        }),
      });
      if (activeIdRef.current === payload.conversation.id && activeOrder.accept(order)) {
        setActiveConversation(payload.conversation);
      }
      setFixedPromptEditorOpen(false);
      report({ anchor: pageAnchor, tone: "success", text: enabled ? "会话固定提示词已开启，后续图片会自动套用。" : "会话固定提示词已关闭。" });
      void syncConversations();
    } catch (caught) {
      reportError(pageAnchor, caught, "固定提示词保存失败");
    } finally {
      setFixedPromptSaving(false);
    }
  }

  async function saveFixedPromptAsTemplate(): Promise<void> {
    if (!activeConversationId) {
      report({ anchor: pageAnchor, tone: "error", text: "请先打开一个会话" });
      return;
    }
    const name = window.prompt("模板名称", activeConversation?.title ? `${activeConversation.title.slice(0, 60)} 固定提示词` : "会话固定提示词");
    if (!name) {
      return;
    }

    try {
      await apiJson("/api/templates/from-conversation-prompt", {
        method: "POST",
        body: JSON.stringify({
          conversationId: activeConversationId,
          name,
          category: "company",
          description: "从会话固定提示词保存",
        }),
      });
      const payload = await apiJson<TemplateListResponse>("/api/templates");
      setTemplates(payload.templates);
      report({ anchor: pageAnchor, tone: "success", text: "会话固定提示词已保存为模板。" });
    } catch (caught) {
      reportError(pageAnchor, caught, "保存模板失败");
    }
  }

  async function continueConversation(): Promise<void> {
    if (!activeConversationId) {
      return; // 没有会话时不显示输入区
    }
    const hasMainImage = Boolean(activeConversation?.latestImage || hasChatPrimaryAttachment);
    const problem = findGenerationProblem({
      model: selectedModel, modelsLoaded: imageModels.loaded, mode: "image_to_image", prompt: chatPrompt,
      promptOptional: activeFixedPromptEnabled, referenceCount: hasMainImage ? chatReferenceCount : 0,
      missingReference: "当前会话还没有可用的图片：请上传一张主图，或等生成完成后再继续。", resolution, quote: chatQuote,
    });
    if (problem) {
      reportProblem("chat", problem, chatFields);
      return;
    }

    await perform("chat", { pending: "正在提交...", failure: "继续会话失败，请重试。", fields: chatFields }, async () => {
      const { primaryId: chatPrimaryId, referenceIds } = await uploadChatSourceIfNeeded();
      const sourceImageId = chatPrimaryId ?? selectedImageId;
      await postGeneration<CreateTaskResponse>(`/api/conversations/${activeConversationId}/messages`, {
        prompt: chatPrompt,
        negativePrompt,
        sourceImageId,
        referenceImageId: referenceIds[0] ?? null,
        referenceImageIds: referenceIds.length > 0 ? referenceIds : undefined,
        ...generationParams(selectedModel, {
          size, resolution, quality, quantity: 1, referenceCount: 1 + referenceIds.length, text: chatText,
        }),
        quantity: 1,
        referenceStrength,
        styleStrength,
      });
      setChatPrompt("");
      clearChatSourceImage();
      void syncConversations();
      return activeFixedPromptEnabled ? "已按会话固定提示词提交，结果会出现在会话末尾。" : "已提交新的图生图任务，结果会出现在会话末尾。";
    });
    refreshAccount();
  }

  async function cancelTask(anchor: string, task: PublicTask): Promise<void> {
    await perform(anchor, { pending: "正在停止...", failure: "没有停止成功，任务可能还在生成" }, async () => {
      const { task: current } = await apiJson<{ task: PublicTask }>(`/api/generation-tasks/${task.id}/cancel`, { method: "POST" });
      void syncConversations(task.conversationId ?? undefined);
      return current.status === "succeeded" ? "任务在停止前已经完成。" : "已停止当前生成任务，费用已退回。";
    });
  }

  // 窄屏各视图共用整页滚动：从很长的会话切换到参数或列表时回到开头。会话视图自己滚动到最新消息
  useLayoutEffect(() => {
    const layout = layoutRef.current;
    if (isNarrow && view !== "chat" && layout && layout.getBoundingClientRect().top < 0) {
      layout.scrollIntoView({ block: "start" });
    }
  }, [isNarrow, view]);

  function openConversation(conversationId: string): void {
    setActiveConversationId(conversationId);
    setSelectedImageId(null);
    clearChatSourceImage();
    report(null);
    setView("chat");
    setListOpen(false);
  }

  function handleViewKey(event: ReactKeyboardEvent<HTMLDivElement>): void {
    const step = event.key === "ArrowRight" ? 1 : event.key === "ArrowLeft" ? -1 : 0;
    if (step === 0) {
      return;
    }
    event.preventDefault();
    const index = workbenchViews.findIndex((item) => item.id === view);
    const next = workbenchViews[(index + step + workbenchViews.length) % workbenchViews.length];
    setView(next.id);
    document.getElementById(`workbench-tab-${next.id}`)?.focus();
  }

  async function deleteConversation(conversationId: string): Promise<void> {
    const conversation = conversations.find((item) => item.id === conversationId);
    const ok = window.confirm(`确定删除会话「${conversation?.title ?? "当前会话"}」吗？会话内的生成结果也会从历史记录中移除。`);
    if (!ok) {
      return;
    }
    try {
      await apiJson(`/api/conversations/${conversationId}`, { method: "DELETE" });
      const remaining = conversations.filter((item) => item.id !== conversationId);
      setConversations(remaining);
      if (activeConversationId === conversationId) {
        const nextId = remaining[0]?.id ?? null;
        setActiveConversationId(nextId);
        setActiveConversation(null);
        setSelectedImageId(null);
        clearChatSourceImage();
      }
      report({ anchor: pageAnchor, tone: "success", text: "会话已删除。" });
      void refreshConversations().catch(() => undefined); // 失败时由定时同步提示
    } catch (caught) {
      reportError(pageAnchor, caught, "删除会话失败");
    }
  }

  const activeTitle = activeConversation
    ? fullTitle(activeConversation.title, [
        activeConversation.latestTask?.prompt,
        ...(activeConversation.tasks ?? []).map((task) => task.prompt),
      ])
    : "会话窗口";
  const conversationList = (
    <ConversationList
      conversations={conversations}
      loaded={listLoaded}
      activeId={activeConversationId}
      syncError={syncError}
      onRetry={() => {
        setSyncError(""); // 先显示“正在加载”
        void syncConversations();
      }}
      onOpen={openConversation}
      onDelete={(id) => void deleteConversation(id)}
    />
  );
  const advancedFields = (
    <div className="advanced-fields">
      <div className="field">
        <label htmlFor="negative">负面提示词</label>
        <textarea
          id="negative"
          className="textarea"
          value={negativePrompt}
          onChange={(event) => setNegativePrompt(event.target.value)}
        />
      </div>
      {capabilities?.promptHints && mode !== "text_to_image" ? (
        <>
          <div className="field">
            <label htmlFor="referenceStrength">参考强度 {referenceStrength.toFixed(2)}</label>
            <input
              id="referenceStrength"
              type="range"
              min="0"
              max="1"
              step="0.05"
              value={referenceStrength}
              onChange={(event) => setReferenceStrength(Number(event.target.value))}
            />
          </div>
          <div className="field">
            <label htmlFor="styleStrength">风格强度 {styleStrength.toFixed(2)}</label>
            <input
              id="styleStrength"
              type="range"
              min="0"
              max="1"
              step="0.05"
              value={styleStrength}
              onChange={(event) => setStyleStrength(Number(event.target.value))}
            />
          </div>
        </>
      ) : null}
    </div>
  );
  const refreshListButton = (
    <button className="icon-button ghost" type="button" onClick={() => void syncConversations()} aria-label="刷新会话列表">
      <RefreshCw size={16} aria-hidden="true" />
    </button>
  );
  const sourceDropHandlers = {
    onDrop: handleSourceDrop,
    onDragOver: handleSourceDragOver,
    onDragEnter: handleSourceDragOver,
    onDragLeave: () => setIsDraggingSourceImage(false),
    onPaste: handleSourcePaste,
  };

  return (
    <FeedbackProvider value={feedbackState}>
      <h1 className="sr-only">生成工作台</h1>

      {isNarrow ? (
        <div className="workbench-tabs" role="tablist" aria-label="工作台视图" onKeyDown={handleViewKey}>
          {workbenchViews.map((item) => (
            <button
              key={item.id}
              id={`workbench-tab-${item.id}`}
              type="button"
              role="tab"
              data-area={item.id}
              aria-selected={view === item.id}
              aria-controls={`workbench-view-${item.id}`}
              tabIndex={view === item.id ? 0 : -1}
              onClick={() => setView(item.id)}
            >
              {item.label}
            </button>
          ))}
        </div>
      ) : null}

      <section className="workbench-layout" ref={layoutRef}>
        <aside className="panel workbench-params" id="workbench-view-params" hidden={isNarrow && view !== "params"}>
          <div className="panel-header" data-area="params">
            <div>
              <h2><AreaIcon area="params" />参数</h2>
            </div>
          </div>
          <div className="panel-body form-stack">
            {caseNotice ? <div className="case-notice" role="status">{caseNotice}</div> : null}
            <FeedbackField name="model">
              <ImageModelPicker id="workbenchModel" state={imageModels} />
              {modelNotice ? <span className="field-hint" role="status">{modelNotice}</span> : null}
            </FeedbackField>

            <div className={clsx("mode-tabs", availableModes.length === 1 && "single")} role="tablist" aria-label="生成模式">
              {availableModes.map((item) => (
                <button
                  key={item}
                  type="button"
                  role="tab"
                  data-mode={item}
                  aria-selected={mode === item}
                  className={clsx(mode === item && "active")}
                  onClick={() => switchMode(item)}
                >
                  {item === "text_to_image" ? <Sparkles size={16} /> : null}
                  {item === "image_to_image" ? <ImagePlus size={16} /> : null}
                  {modeLabels[item]}
                </button>
              ))}
            </div>

            <div className="field">
              <label htmlFor="template">模板</label>
              <SelectMenu
                id="template"
                value={templateId}
                options={[
                  { value: "", label: "不使用模板" },
                  ...(caseTemplate ? [{ value: caseTemplate.id, label: caseTemplate.name, group: "来自案例中心" }] : []),
                  ...templateOptions,
                ]}
                onChange={applyTemplate}
              />
            </div>

            {selectedTemplate ? (
              <div className="template-production-card">
                <div>
                  <span className="badge">{selectedTemplate.category === "platform" ? "生产模板" : "模板"}</span>
                  <strong>{selectedTemplate.name}</strong>
                </div>
                <p>{selectedTemplate.description || "选择模板后会自动套用比例、负面词和风格参数。"}</p>
                <span>{imageSizeLabels[normalizeImageSizeOption(selectedTemplate.defaultSize)]}</span>
              </div>
            ) : null}

            {selectedTemplate?.templateVariables.length ? (
              <div className="template-variable-panel">
                <div className="template-variable-heading">
                  <strong>填写生产参数</strong>
                  <span>填表后自动生成最终 Prompt</span>
                </div>
                {selectedTemplate.templateVariables.map((variable) => (
                  <FeedbackField name={`variable:${variable.key}`} className="field" key={variable.key}>
                    <label htmlFor={`template-variable-${variable.key}`}>
                      {variable.label}
                      {variable.required ? <span className="required-mark"> *</span> : null}
                    </label>
                    {variable.type === "textarea" ? (
                      <textarea
                        id={`template-variable-${variable.key}`}
                        className="textarea compact-textarea"
                        value={templateVariableValues[variable.key] ?? ""}
                        placeholder={variable.placeholder ?? undefined}
                        onChange={(event) => updateTemplateVariable(variable, event.target.value)}
                      />
                    ) : variable.type === "select" ? (
                      <SelectMenu
                        id={`template-variable-${variable.key}`}
                        value={templateVariableValues[variable.key] ?? ""}
                        options={[{ value: "", label: "请选择" }, ...variable.options]}
                        onChange={(value) => updateTemplateVariable(variable, value)}
                      />
                    ) : (
                      <WrapInput
                        id={`template-variable-${variable.key}`}
                        value={templateVariableValues[variable.key] ?? ""}
                        placeholder={variable.placeholder ?? undefined}
                        onChange={(value) => updateTemplateVariable(variable, value)}
                      />
                    )}
                    {variable.helperText ? <small>{variable.helperText}</small> : null}
                  </FeedbackField>
                ))}
              </div>
            ) : null}

            <FeedbackField name="prompt" className="field">
              <div className="field-label-row">
                <label htmlFor="prompt">{selectedTemplate ? "最终 Prompt" : "Prompt"}</label>
                {imageModels.promptOptimizerEnabled ? (
                  <button
                    className="button subtle mini-button"
                    type="button"
                    onClick={() => void optimizePrompt()}
                    disabled={promptOptimizing}
                  >
                    <Sparkles size={13} aria-hidden="true" />
                    {promptOptimizing ? "优化中" : "优化提示词"}
                  </button>
                ) : null}
              </div>
              <ActionMessage anchor="optimize" />
              <textarea
                id="prompt"
                className="textarea"
                value={prompt}
                onChange={(event) => setPrompt(event.target.value)}
              />
            </FeedbackField>

            <input
              ref={fileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              multiple
              hidden
              onChange={(event) => {
                handleFilesChange(event.target.files);
                event.currentTarget.value = ""; // 允许再次选择同一个文件
              }}
            />
            {mode === "text_to_image" && referenceHint && editModel ? (
              <FeedbackField name="reference" className="reference-hint">
                <span>这个案例原本配有参考图：上传后按图生图生成，不上传则直接按文生图生成。</span>
                <button className="button subtle mini-button" type="button" onClick={() => fileInputRef.current?.click()}>
                  <ImagePlus size={13} aria-hidden="true" />
                  添加参考图
                </button>
              </FeedbackField>
            ) : null}
            {mode !== "text_to_image" ? (
              <FeedbackField name="reference" className="field">
                <span className="field-label">参考图</span>
                {sourcePreviews.length > 0 ? (
                  <div className={clsx("upload-target", isDraggingSourceImage && "dragging")} {...sourceDropHandlers}>
                    <div className="source-preview-grid">
                      {sourcePreviews.map((preview, idx) => (
                        <div key={idx} className="source-preview-inline">
                          <img className="upload-preview" src={preview} alt={`参考图 ${idx + 1}`} />
                          <button className="icon-button" type="button" aria-label={`移除参考图 ${idx + 1}`} onClick={() => removeSourceFile(idx)}>
                            <X size={12} aria-hidden="true" />
                          </button>
                        </div>
                      ))}
                    </div>
                    <button className="button subtle mini-button" type="button" onClick={() => fileInputRef.current?.click()}>
                      <Upload size={13} aria-hidden="true" />
                      {sourceFiles.length > 0 ? "继续添加图片" : "换成其他图片"}
                    </button>
                  </div>
                ) : (
                  <button
                    className={clsx("upload-target", isDraggingSourceImage && "dragging")}
                    type="button"
                    onClick={() => fileInputRef.current?.click()}
                    {...sourceDropHandlers}
                  >
                    <Upload size={20} aria-hidden="true" />
                    <span>
                      {sourceImageIds.length > 0
                        ? "已选择 1 张历史图片作为参考图；点击可换成其他图片"
                        : `点击、拖拽或粘贴 PNG / JPG / WEBP（最多 ${referenceLimit} 张）`}
                    </span>
                  </button>
                )}
                <div className="upload-actions">
                  <button className="button subtle" type="button" onClick={handlePasteImage}>
                    粘贴剪贴板图片
                  </button>
                  <span>也可以直接把图片拖到上方区域</span>
                </div>
                {sourceImagePurposeLabels.length > 0 ? (
                  <div className="source-purpose-row">
                    <span>自动识别用途</span>
                    {sourceImagePurposeLabels.map((label, index) => (
                      <strong key={`${label}-${index}`}>{label}</strong>
                    ))}
                  </div>
                ) : null}
              </FeedbackField>
            ) : null}

            <FeedbackField name="size">
              <div className="field-row">
                <SizeControls
                  id="workbench"
                  model={selectedModel}
                  size={size}
                  resolution={resolution}
                  quality={quality}
                  onSizeChange={setSize}
                  onResolutionChange={setResolution}
                />
                <div className="field">
                  <span className="field-label">数量</span>
                  <div className="segmented">
                    {quantityOptions.map((item) => (
                      <button
                        key={item}
                        type="button"
                        className={clsx(quantity === item && "active")}
                        onClick={() => setQuantity(item)}
                      >
                        {item}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </FeedbackField>

            <FeedbackField name="quality">
              <QualityField id="workbenchQuality" model={selectedModel} value={quality} size={size} resolution={resolution} onChange={setQuality} />
            </FeedbackField>

            {isPhone ? (
              <PhoneSheet label="高级参数">{advancedFields}</PhoneSheet>
            ) : (
              <details className="advanced">
                <summary>高级参数</summary>
                {advancedFields}
              </details>
            )}

          </div>

          {/* 固定在参数栏底部；提示紧挨着按钮，不会滚出视野 */}
          <div className="workbench-action-bar" data-swaps="">
            <ActionMessage anchor="generate" />
            <FeedbackField name="price">
              <PriceSummary quote={quote} quantity={quantity} />
            </FeedbackField>
            <button
              className="button primary sidebar-generate-button"
              type="button"
              onClick={() => void submitTask()}
              disabled={busy}
            >
              <Send size={16} aria-hidden="true" />
              {busy ? "提交中" : "生成"}
            </button>
          </div>
        </aside>

        <section className="panel conversation-panel" id="workbench-view-chat" hidden={isNarrow && view !== "chat"}>
          <div className="panel-header" data-area="chat">
            <div>
              <h2><AreaIcon area="chat" /><ClampText key={activeConversation?.id}>{activeTitle}</ClampText></h2>
            </div>
            <div className="panel-header-actions">
              {!isWide && !isNarrow ? (
                <button className="button subtle" type="button" data-open-conversations onClick={() => setListOpen(true)}>
                  <MessagesSquare size={16} aria-hidden="true" />
                  会话列表
                </button>
              ) : null}
              <button
                className="icon-button ghost"
                type="button"
                onClick={() => void syncConversations()}
                aria-label="刷新会话"
              >
                <RefreshCw size={16} aria-hidden="true" />
              </button>
            </div>
          </div>
          {/* 窄屏提交成功后会切换到这里，看不到参数栏里的提示；会话加载后改在底部的输入区显示 */}
          {isNarrow && !activeConversation && feedbackState.feedback?.tone === "success" ? <ActionMessage anchor="generate" /> : null}
          <div className="panel-body conversation-body">
            {activeConversation ? (
              <ConversationWindow
                conversation={activeConversation}
                visible={!isNarrow || view === "chat"}
                paged={isNarrow}
                submitted={feedbackState.feedback?.tone === "success"}
                disconnected={syncError !== ""}
                templates={templates}
                templateOptions={templateOptions}
                chatPrompt={chatPrompt}
                chatBusy={chatBusy}
                canEditImages={canEditImages}
                chatPrice={chatQuote?.error === null ? `${chatQuote.usage ? "预计最多 " : ""}${chatQuote.total}` : null}
                canContinue={Boolean(activeConversation.latestImage || hasChatPrimaryAttachment)}
                selectedImageId={selectedImageId}
                chatAttachments={chatAttachments}
                isDraggingChatSourceImage={isDraggingChatSourceImage}
                fixedPromptDraft={fixedPromptDraft}
                fixedPromptEditorOpen={fixedPromptEditorOpen}
                fixedPromptSaving={fixedPromptSaving}
                onChatPromptChange={setChatPrompt}
                onChatSourceFilesChange={handleChatSourceFilesChange}
                onRemoveChatAttachment={removeChatAttachment}
                onSetChatAttachmentRole={setChatAttachmentRole}
                onChatSourceDrop={handleChatSourceDrop}
                onChatSourceDragOver={handleChatSourceDragOver}
                onChatSourceDragLeave={() => setIsDraggingChatSourceImage(false)}
                onChatSourcePaste={handleChatSourcePaste}
                onPasteChatSourceImage={handlePasteChatSourceImage}
                onClearChatSourceImage={clearChatSourceImage}
                onFixedPromptDraftChange={setFixedPromptDraft}
                onFixedPromptEditorOpenChange={setFixedPromptEditorOpen}
                onSaveFixedPrompt={saveConversationFixedPrompt}
                onSaveFixedPromptAsTemplate={saveFixedPromptAsTemplate}
                onContinue={continueConversation}
                onSelectImage={(image) => setSelectedImageId((current) => (current === image.id ? null : image.id))}
                onCancelTask={cancelTask}
                onRetryTask={retryTask}
                onCopy={copyPrompt}
                onRegenerate={regenerateFromImage}
                onEdit={editWithImage}
                onSaveTemplate={saveImageAsTemplate}
              />
            ) : (
              <div className="empty-state">
                <div>
                  <strong>还没有打开会话</strong>
                  <span>点击生成后会自动创建会话，也可以从会话列表打开。</span>
                </div>
              </div>
            )}
          </div>
        </section>

        {isWide || isNarrow ? (
          <aside className="panel queue-panel" id="workbench-view-list" hidden={isNarrow && view !== "list"}>
            <div className="panel-header" data-area="list">
              <div>
                <h2><AreaIcon area="list" />会话列表</h2>
              </div>
              {refreshListButton}
            </div>
            {conversationList}
          </aside>
        ) : null}
      </section>
      {!isWide && !isNarrow ? (
        <Drawer open={listOpen} area="list" title="会话列表" actions={refreshListButton} onClose={() => setListOpen(false)}>
          {conversationList}
        </Drawer>
      ) : null}
      <FloatingFeedback />
    </FeedbackProvider>
  );
}

function ConversationList({
  conversations,
  loaded,
  activeId,
  syncError,
  onRetry,
  onOpen,
  onDelete,
}: {
  conversations: PublicConversation[];
  loaded: boolean;
  activeId: string | null;
  syncError: string;
  onRetry: () => void;
  onOpen: (conversationId: string) => void;
  onDelete: (conversationId: string) => void;
}) {
  return (
    <div className="panel-body queue-list">
      {syncError && loaded ? <div className="toast-line error">{syncError}</div> : null}
      {!loaded && syncError ? (
        <LoadFailed title="会话没有加载出来" note="可能是网络或服务器暂时有问题，会话没有丢。" onRetry={onRetry} />
      ) : null}
      {!loaded && !syncError ? (
        <div className="empty-state" role="status">
          <span>正在加载…</span>
        </div>
      ) : null}
      {conversations.map((conversation) => {
        const task = conversation.latestTask;
        const title = fullTitle(conversation.title, [task?.prompt]);
        return (
          <article
            className={clsx("queue-item conversation-list-item", activeId === conversation.id && "active")}
            key={conversation.id}
            role="button"
            tabIndex={0}
            onClick={() => onOpen(conversation.id)}
            onKeyDown={(event) => {
              // 焦点在卡片里的按钮上时，按键属于那个按钮
              if (event.target === event.currentTarget && (event.key === "Enter" || event.key === " ")) {
                event.preventDefault();
                onOpen(conversation.id);
              }
            }}
          >
            <div className="queue-item-top">
              <span className="badge" data-mode={task?.mode}>
                <Layers size={13} aria-hidden="true" />
                {task ? modeLabels[task.mode] : "会话"}
              </span>
              <div className="conversation-item-actions">
                {task ? (
                  <span data-stage={task.progressStage} className={clsx("badge", task.status === "succeeded" && "success", task.status === "failed" && "danger", task.status === "processing" && "warning")}>
                    <span className={clsx("status-dot", task.status)} />
                    {taskDisplayLabel(task)}
                  </span>
                ) : null}
                <button
                  className="icon-button danger"
                  type="button"
                  onClick={(event) => {
                    event.stopPropagation();
                    onDelete(conversation.id);
                  }}
                  title="删除会话"
                  aria-label="删除会话"
                >
                  <Trash2 size={14} aria-hidden="true" />
                </button>
              </div>
            </div>
            <strong><ClampText>{title}</ClampText></strong>
            {task && !repeatsTitle(title, task.prompt) ? (
              <div className="queue-prompt"><ClampText>{task.prompt}</ClampText></div>
            ) : null}
            {task?.modelName ? <small><ModelName name={task.modelName} /></small> : null}
            <small>{formatDateTime(conversation.updatedAt)}</small>
            {task?.errorMessage ? <small className="toast-line error" data-stage={task.progressStage}>{compactErrorMessage(task.errorMessage)}</small> : null}
          </article>
        );
      })}
      {loaded && conversations.length === 0 ? (
        <div className="empty-state">
          <span>暂无会话</span>
        </div>
      ) : null}
    </div>
  );
}

function ConversationWindow({
  conversation,
  visible,
  paged,
  submitted,
  disconnected,
  templates,
  templateOptions,
  chatPrompt,
  chatBusy,
  canEditImages,
  chatPrice,
  canContinue,
  selectedImageId,
  chatAttachments,
  isDraggingChatSourceImage,
  fixedPromptDraft,
  fixedPromptEditorOpen,
  fixedPromptSaving,
  onChatPromptChange,
  onChatSourceFilesChange,
  onRemoveChatAttachment,
  onSetChatAttachmentRole,
  onChatSourceDrop,
  onChatSourceDragOver,
  onChatSourceDragLeave,
  onChatSourcePaste,
  onPasteChatSourceImage,
  onClearChatSourceImage,
  onFixedPromptDraftChange,
  onFixedPromptEditorOpenChange,
  onSaveFixedPrompt,
  onSaveFixedPromptAsTemplate,
  onContinue,
  onSelectImage,
  onCancelTask,
  onRetryTask,
  onCopy,
  onRegenerate,
  onEdit,
  onSaveTemplate,
}: {
  conversation: PublicConversation;
  /** 窄屏切换到其他视图时为 false */
  visible: boolean;
  /** 窄屏：随整页滚动，输入区固定在窗口底部 */
  paged: boolean;
  /** 刚从参数栏提交成功；窄屏时那里的提示已经看不到 */
  submitted: boolean;
  /** 后台同步失败，正在重试；会话内容和状态可能不是最新的 */
  disconnected: boolean;
  templates: PublicTemplate[];
  templateOptions: SelectMenuOption[];
  chatPrompt: string;
  chatBusy: boolean;
  canEditImages: boolean;
  /** 显示在按钮上，例如 "3" 或 "预计最多 12" */
  chatPrice: string | null;
  canContinue: boolean;
  selectedImageId: string | null;
  chatAttachments: ChatImageAttachment[];
  isDraggingChatSourceImage: boolean;
  fixedPromptDraft: string;
  fixedPromptEditorOpen: boolean;
  fixedPromptSaving: boolean;
  onChatPromptChange: (value: string) => void;
  onChatSourceFilesChange: (files: FileList | File[] | null) => void;
  onRemoveChatAttachment: (localId: string) => void;
  onSetChatAttachmentRole: (localId: string, role: ChatAttachmentRole) => void;
  onChatSourceDrop: (event: DragEvent<HTMLDivElement>) => void;
  onChatSourceDragOver: (event: DragEvent<HTMLDivElement>) => void;
  onChatSourceDragLeave: () => void;
  onChatSourcePaste: (event: ClipboardEvent<HTMLDivElement>) => void;
  onPasteChatSourceImage: () => Promise<void>;
  onClearChatSourceImage: () => void;
  onFixedPromptDraftChange: (value: string) => void;
  onFixedPromptEditorOpenChange: (value: boolean) => void;
  onSaveFixedPrompt: (enabled: boolean) => Promise<void>;
  onSaveFixedPromptAsTemplate: () => Promise<void>;
  onContinue: () => Promise<void>;
  onSelectImage: (image: PublicImage) => void;
  onCancelTask: CancelTask;
  onRetryTask: RetryTask;
  onCopy: (prompt: string) => Promise<void>;
  onRegenerate: (image: PublicImage) => Promise<void>;
  onEdit: (image: PublicImage) => void;
  onSaveTemplate: (image: PublicImage) => Promise<void>;
}) {
  const { creditUnit } = useAccount();
  const chatFileInputRef = useRef<HTMLInputElement | null>(null);
  const taskMap = useMemo(
    () => new Map((conversation.tasks ?? []).map((task) => [task.id, task])),
    [conversation.tasks],
  );
  const messages = conversation.messages ?? [];
  const threadRef = useRef<HTMLDivElement | null>(null);
  const lastMessageId = messages.at(-1)?.id;

  // 有新消息（提交、完成、失败）时滚动到它的开头，否则长提示词会把进度和结果挡在下面。
  useEffect(() => {
    const thread = threadRef.current;
    const last = thread?.lastElementChild;
    if (!visible || !thread || !last || !lastMessageId) {
      return;
    }
    if (paged) {
      last.scrollIntoView({ block: "start" }); // 偏移量见 scroll-margin
    } else {
      thread.scrollTop += last.getBoundingClientRect().top - thread.getBoundingClientRect().top - 12;
    }
  }, [conversation.id, lastMessageId, paged, visible]);

  const hasFixedPrompt = Boolean(conversation.fixedPromptEnabled && conversation.fixedPrompt);
  const hasPrimaryAttachment = chatAttachments.some((attachment) => attachment.role === "primary");
  const canSubmit = canEditImages && (canContinue || hasPrimaryAttachment);
  const placeholder = !canEditImages
    ? "当前模型不支持图生图，请在参数中更换模型后继续..."
    : hasFixedPrompt
      ? "可选：补充本次需要特别处理的地方..."
      : canSubmit
        ? "描述你想怎么处理这张图..."
        : "上传主图，或等待当前会话先生成一张图片";

  // 窄屏的输入框从一行开始，随内容增高，尽量少占结果的位置。提示文字较长时也会折行，所以换了提示或转动屏幕时要重新计算
  const promptRef = useRef<HTMLTextAreaElement | null>(null);
  useLayoutEffect(() => {
    const box = promptRef.current;
    if (!box) {
      return;
    }
    const fit = () => {
      box.style.height = "";
      if (paged && visible && box.scrollHeight > box.clientHeight) {
        box.style.height = `${box.scrollHeight + box.offsetHeight - box.clientHeight}px`;
      }
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [chatPrompt, paged, placeholder, visible]);

  return (
    <div className="conversation-window">
      <FixedPromptPanel
        conversation={conversation}
        templates={templates}
        templateOptions={templateOptions}
        draft={fixedPromptDraft}
        editing={fixedPromptEditorOpen}
        saving={fixedPromptSaving}
        onDraftChange={onFixedPromptDraftChange}
        onEditingChange={onFixedPromptEditorOpenChange}
        onSave={onSaveFixedPrompt}
        onSaveAsTemplate={onSaveFixedPromptAsTemplate}
      />
      <div className="conversation-thread" ref={threadRef} data-swaps="">
        {messages.length > 0 ? (
          messages.map((item) => {
            const task = item.taskId ? taskMap.get(item.taskId) : null;
            return (
              <ConversationMessageItem
                key={item.id}
                message={item}
                task={task ?? null}
                selectedImageId={selectedImageId}
                onSelectImage={onSelectImage}
                onCancelTask={onCancelTask}
                onRetryTask={onRetryTask}
                onCopy={onCopy}
                onRegenerate={onRegenerate}
                onEdit={onEdit}
                onSaveTemplate={onSaveTemplate}
              />
            );
          })
        ) : (
          <div className="empty-state">
            <div>
              <strong>会话准备好了</strong>
              <span>第一条生成任务提交后，消息和结果会出现在这里。</span>
            </div>
          </div>
        )}
      </div>

      <div
        className={clsx("chat-composer", chatAttachments.length > 0 && "with-attachments", isDraggingChatSourceImage && "dragging")}
        onDrop={onChatSourceDrop}
        onDragOver={onChatSourceDragOver}
        onDragEnter={onChatSourceDragOver}
        onDragLeave={onChatSourceDragLeave}
        onPaste={onChatSourcePaste}
      >
        <FeedbackField name="chat-reference" className="chat-composer-row">
          <div className="chat-reference-strip">
            <button
              className="button subtle chat-upload-button"
              type="button"
              onClick={() => chatFileInputRef.current?.click()}
              disabled={chatBusy || !canEditImages}
            >
              <Upload size={15} aria-hidden="true" />
              上传图片
            </button>
            <button
              className="icon-button"
              type="button"
              onClick={onPasteChatSourceImage}
              disabled={chatBusy || !canEditImages}
              title="粘贴图片"
            >
              <ClipboardPaste size={15} aria-hidden="true" />
            </button>
            <small>
              {hasPrimaryAttachment
                ? "主图：本次上传图片"
                : selectedImageId
                ? "主图：当前选中的生成结果"
                : "主图：当前会话最新生成结果"}
              {disconnected ? <span className="sync-notice" role="status">连接中断，正在重试…</span> : null}
            </small>
            {chatAttachments.length > 0 ? (
              <button className="button subtle" type="button" onClick={onClearChatSourceImage} disabled={chatBusy}>
                清空图片
              </button>
            ) : null}
            <input
              ref={chatFileInputRef}
              type="file"
              accept="image/png,image/jpeg,image/webp"
              hidden
              onChange={(event) => {
                onChatSourceFilesChange(event.target.files);
                event.currentTarget.value = "";
              }}
            />
          </div>
          {chatAttachments.length > 0 ? (
            <div className="chat-attachment-grid">
              {chatAttachments.map((attachment) => (
                <ChatAttachmentCard
                  key={attachment.localId}
                  attachment={attachment}
                  disabled={chatBusy}
                  onRemove={onRemoveChatAttachment}
                  onSetRole={onSetChatAttachmentRole}
                />
              ))}
            </div>
          ) : null}
        </FeedbackField>
        <FeedbackField name="chat-prompt">
          <textarea
            ref={promptRef}
            className="textarea"
            rows={paged ? 1 : undefined}
            aria-label="本次描述"
            value={chatPrompt}
            onChange={(event) => onChatPromptChange(event.target.value)}
            placeholder={placeholder}
            disabled={chatBusy}
          />
        </FeedbackField>
        <button className="button primary" type="button" onClick={() => void onContinue()} disabled={chatBusy}>
          <Send size={16} aria-hidden="true" />
          {chatBusy ? "提交中" : hasFixedPrompt ? "按固定提示词处理" : "继续图生图"}
          {chatPrice !== null && canEditImages ? `（${chatPrice} ${creditUnit}）` : ""}
        </button>
        <div className="chat-composer-row">
          <ActionMessage anchor="chat" />
          {paged && submitted ? <ActionMessage anchor="generate" /> : null}
        </div>
      </div>
    </div>
  );
}

function FixedPromptPanel({
  conversation,
  templates,
  templateOptions,
  draft,
  editing,
  saving,
  onDraftChange,
  onEditingChange,
  onSave,
  onSaveAsTemplate,
}: {
  conversation: PublicConversation;
  templates: PublicTemplate[];
  templateOptions: SelectMenuOption[];
  draft: string;
  editing: boolean;
  saving: boolean;
  onDraftChange: (value: string) => void;
  onEditingChange: (value: boolean) => void;
  onSave: (enabled: boolean) => Promise<void>;
  onSaveAsTemplate: () => Promise<void>;
}) {
  const enabled = Boolean(conversation.fixedPromptEnabled && conversation.fixedPrompt);
  const isPhone = useMediaQuery(phoneLayout);

  if (isPhone) {
    return (
      <>
        <button className="sheet-row" type="button" aria-haspopup="dialog" onClick={() => onEditingChange(true)}>
          <span>会话固定提示词</span>
          <small>{enabled ? "已开启" : "未开启"}</small>
          <ChevronRight size={16} aria-hidden="true" />
        </button>
        <Drawer
          open={editing}
          title="会话固定提示词"
          onClose={() => onEditingChange(false)}
          footer={
            <>
              {enabled ? (
                <button className="button" type="button" onClick={() => onSave(false)} disabled={saving}>关闭固定提示词</button>
              ) : null}
              <button className="button primary" type="button" onClick={() => onSave(true)} disabled={saving}>
                {saving ? "保存中" : enabled ? "保存" : "开启并保存"}
              </button>
            </>
          }
        >
          <div className="fixed-prompt-editor">
            <p>开启后，后续发到这个会话的图片都会自动套用同一套提示词；输入框只需要写本次补充。</p>
            <FeedbackField name="fixed-prompt">
              <textarea
                className="textarea"
                aria-label="会话固定提示词"
                value={draft}
                onChange={(event) => onDraftChange(event.target.value)}
                placeholder="例如：把上传图片统一处理成白底电商主图，保留产品主体，柔和自然光，高级商业质感..."
              />
            </FeedbackField>
            <SelectMenu
              aria-label="从模板填入"
              placeholder="从模板填入"
              value=""
              options={templateOptions}
              onChange={(id) => onDraftChange(templates.find((item) => item.id === id)?.defaultPrompt ?? draft)}
            />
            {enabled ? (
              <button className="button subtle" type="button" onClick={onSaveAsTemplate}>保存为模板</button>
            ) : null}
          </div>
        </Drawer>
      </>
    );
  }

  return (
    <section className={clsx("fixed-prompt-panel", enabled && "enabled")}>
      <div className="fixed-prompt-title">
        <span className="badge">
          {enabled ? <Pin size={13} aria-hidden="true" /> : <FileText size={13} aria-hidden="true" />}
          会话固定提示词
        </span>
        {!enabled && !editing ? (
          <p>开启后，后续发到这个会话的图片都会自动套用同一套提示词；输入框只需要写本次补充。</p>
        ) : null}
        <div className="fixed-prompt-actions">
          {enabled && !editing ? (
            <>
              <button className="button subtle" type="button" onClick={() => onEditingChange(true)}>
                编辑
              </button>
              <button className="button subtle" type="button" onClick={onSaveAsTemplate}>
                保存为模板
              </button>
              <button className="button subtle" type="button" onClick={() => onSave(false)} disabled={saving}>
                <PinOff size={13} aria-hidden="true" />
                关闭
              </button>
            </>
          ) : null}
          {!enabled && !editing ? (
            <button className="button subtle" type="button" onClick={() => onEditingChange(true)}>
              <Pin size={13} aria-hidden="true" />
              设置
            </button>
          ) : null}
        </div>
      </div>

      {editing ? (
        <div className="fixed-prompt-editor">
          <FeedbackField name="fixed-prompt">
            <textarea
              className="textarea"
              value={draft}
              onChange={(event) => onDraftChange(event.target.value)}
              placeholder="例如：把上传图片统一处理成白底电商主图，保留产品主体，柔和自然光，高级商业质感..."
            />
          </FeedbackField>
          <div className="fixed-prompt-editor-actions">
            <SelectMenu
              aria-label="从模板填入"
              placeholder="从模板填入"
              value=""
              options={templateOptions}
              onChange={(id) => onDraftChange(templates.find((item) => item.id === id)?.defaultPrompt ?? draft)}
            />
            <button className="button subtle" type="button" onClick={() => onEditingChange(false)} disabled={saving}>
              取消
            </button>
            <button className="button primary" type="button" onClick={() => onSave(true)} disabled={saving}>
              <Check size={14} aria-hidden="true" />
              {saving ? "保存中" : "开启并保存"}
            </button>
          </div>
        </div>
      ) : enabled && conversation.fixedPrompt ? (
        <ClampText>{conversation.fixedPrompt}</ClampText>
      ) : null}
    </section>
  );
}

function ChatAttachmentCard({
  attachment,
  disabled,
  onRemove,
  onSetRole,
}: {
  attachment: ChatImageAttachment;
  disabled: boolean;
  onRemove: (localId: string) => void;
  onSetRole: (localId: string, role: ChatAttachmentRole) => void;
}) {
  return (
    <div className={clsx("chat-attachment-card", attachment.role === "primary" && "primary")}>
      <img src={attachment.preview} alt={attachment.name} />
      <div>
        <strong>{attachment.role === "primary" ? "主图" : "参考图"}</strong>
        <span>{attachment.name}</span>
      </div>
      <div className="chat-attachment-actions">
        <button
          className={clsx("button subtle", attachment.role === "primary" && "active")}
          type="button"
          onClick={() => onSetRole(attachment.localId, "primary")}
          disabled={disabled || attachment.role === "primary"}
        >
          主图
        </button>
        <button
          className={clsx("button subtle", attachment.role === "reference" && "active")}
          type="button"
          onClick={() => onSetRole(attachment.localId, "reference")}
          disabled={disabled || attachment.role === "reference"}
        >
          参考
        </button>
        <button className="icon-button ghost" type="button" onClick={() => onRemove(attachment.localId)} disabled={disabled} aria-label={`移除 ${attachment.name}`}>
          <X size={13} aria-hidden="true" />
        </button>
      </div>
    </div>
  );
}

function ConversationMessageItem({
  message,
  task,
  selectedImageId,
  onSelectImage,
  onCancelTask,
  onRetryTask,
  onCopy,
  onRegenerate,
  onEdit,
  onSaveTemplate,
}: {
  message: PublicConversationMessage;
  task: PublicTask | null;
  selectedImageId: string | null;
  onSelectImage: (image: PublicImage) => void;
  onCancelTask: CancelTask;
  onRetryTask: RetryTask;
  onCopy: (prompt: string) => Promise<void>;
  onRegenerate: (image: PublicImage) => Promise<void>;
  onEdit: (image: PublicImage) => void;
  onSaveTemplate: (image: PublicImage) => Promise<void>;
}) {
  const { creditUnit } = useAccount();
  const anchor = `message:${message.id}`;
  const pending = useIsPending(anchor);
  const isUser = message.role === "user";
  const images = message.images?.length ? message.images : message.image ? [message.image] : [];
  const canStopTask = task?.status === "queued" || task?.status === "processing";
  const isStoppedTask = task?.status === "failed" && task.errorMessage === "用户已停止生成";
  const canRetryTask = !isUser && task?.status === "failed";
  const shouldShowTaskError =
    task?.errorMessage &&
    !isUser &&
    !message.content.startsWith("生成失败：") &&
    task.errorMessage !== "用户已停止生成";
  const [expandedImage, setExpandedImage] = useState<PublicImage | null>(null);

  return (
    <article className={clsx("message-row", isUser ? "user" : "assistant")}>
      <div className={clsx("message-bubble", images.length > 1 && "multi-image-message")}>
        <div className="message-meta">
          <span>{isUser ? "你" : <ModelName name={task?.modelName ?? "AI"} />}</span>
          {task ? (
            <div className="message-meta-actions">
              <span className={clsx("badge", task.status === "succeeded" && "success", task.status === "failed" && (isStoppedTask ? "neutral" : "danger"), task.status === "processing" && "warning")}>
                <span className={clsx("status-dot", isStoppedTask ? "canceled" : task.status)} />
                {taskDisplayLabel(task)}
              </span>
              {/* 进行中只有用户这条消息；结束后写在结果那条，不用往下滚就能看到 */}
              {!isUser || canStopTask ? <TaskTime task={task} /> : null}
              {canStopTask ? (
                <button
                  className="button subtle stop-task-button"
                  type="button"
                  onClick={() => void onCancelTask(anchor, task)}
                  disabled={pending}
                >
                  <Square size={13} aria-hidden="true" />
                  {pending ? "停止中" : "停止"}
                </button>
              ) : null}
              {canRetryTask ? (
                <>
                  <button
                    className="button subtle retry-task-button"
                    type="button"
                    onClick={() => void onRetryTask(anchor, task)}
                    disabled={pending}
                  >
                    <RefreshCw size={13} aria-hidden="true" />
                    {pending ? "重试中" : isStoppedTask ? "重新生成" : "重试"}
                  </button>
                  {!isStoppedTask ? (
                    <button
                      className="button subtle retry-task-button"
                      type="button"
                      onClick={() => void onRetryTask(anchor, task, "low_concurrency")}
                      disabled={pending}
                    >
                      <Gauge size={13} aria-hidden="true" />
                      低并发重试
                    </button>
                  ) : null}
                </>
              ) : null}
            </div>
          ) : null}
        </div>
        <ActionMessage anchor={anchor} />
        <p>{displayMessageContent(message.content)}</p>
        {isUser && task ? (
          <small className="task-parameters">
            {[
              task.requestedSize ? `请求尺寸 ${task.requestedSize}` : "",
              task.quality ? `画质 ${qualityLabels[task.quality] ?? task.quality}` : "",
              taskPriceLabel(task, creditUnit),
            ].filter(Boolean).join(" · ")}
          </small>
        ) : null}
        {isUser && task?.fixedPrompt ? (
          <div className="message-fixed-prompt">
            <span>已应用会话固定提示词</span>
            <ClampText>{task.fixedPrompt}</ClampText>
            {task.promptSuffix ? <ClampText>{`本次补充：${task.promptSuffix}`}</ClampText> : null}
          </div>
        ) : null}
        {isUser && message.sourceImage ? <SourceReferencePreview image={message.sourceImage} label="主图" /> : null}
        {isUser && task ? <SourceReferencePreviewList images={task.referenceImages.length > 0 ? task.referenceImages : task.referenceImage ? [task.referenceImage] : []} /> : null}
        {shouldShowTaskError ? <small className="toast-line error">{compactErrorMessage(task.errorMessage)}</small> : null}
        {!isUser && task && images.length === 0 && (task.status === "queued" || task.status === "processing") ? (
          <GenerationPlaceholderGrid task={task} />
        ) : null}
        {images.length > 1 ? (
          <div className="message-image-grid">
            {images.map((image) => (
              <ImageCard
                key={image.id}
                image={image}
                selected={selectedImageId === image.id}
                onOpen={setExpandedImage}
                onSelect={onSelectImage}
                onCopy={onCopy}
                onRegenerate={onRegenerate}
                onEdit={onEdit}
                onSaveTemplate={onSaveTemplate}
              />
            ))}
          </div>
        ) : images[0] ? (
          <ImageCard
            image={images[0]}
            selected={selectedImageId === images[0].id}
            onOpen={setExpandedImage}
                onSelect={onSelectImage}
            onCopy={onCopy}
            onRegenerate={onRegenerate}
            onEdit={onEdit}
            onSaveTemplate={onSaveTemplate}
          />
        ) : null}
        {expandedImage ? <ImageLightbox image={expandedImage} onClose={() => setExpandedImage(null)} /> : null}
      </div>
    </article>
  );
}

function GenerationPlaceholderGrid({ task }: { task: PublicTask }) {
  const count = Math.max(1, task.quantity);
  const label = taskDisplayLabel(task);
  return (
    <div className={clsx("generation-placeholder-grid", count > 1 && "multi")} aria-label={`正在生成 ${count} 张图片`}>
      {Array.from({ length: count }, (_, index) => (
        <div className="generation-placeholder-card" key={`${task.id}-${index}`}>
          <div className="generation-placeholder-shimmer" />
          <div className="generation-placeholder-meta">
            <Sparkles size={15} aria-hidden="true" />
            <span>{label}</span>
            <small>{index + 1}/{count}</small>
          </div>
        </div>
      ))}
    </div>
  );
}

function ImageCard({
  image,
  selected = false,
  onOpen,
  onSelect,
  onCopy,
  onRegenerate,
  onEdit,
  onSaveTemplate,
}: {
  image: PublicImage;
  selected?: boolean;
  onOpen: (image: PublicImage) => void;
  /** 选为下一次图生图的主图；再点一次取消 */
  onSelect: (image: PublicImage) => void;
  onCopy: (prompt: string) => Promise<void>;
  onRegenerate: (image: PublicImage) => Promise<void>;
  onEdit: (image: PublicImage) => void;
  onSaveTemplate: (image: PublicImage) => Promise<void>;
}) {
  const pending = useIsPending(imageAnchor(image));

  return (
    <article className="image-card">
      <button
        className={clsx("image-frame-button", selected && "selected")}
        type="button"
        onClick={() => onOpen(image)}
        aria-label="查看大图"
      >
        <div className="image-frame" style={imageAspect(image)}>
          <img src={image.url} alt={image.prompt} />
        </div>
        {selected ? <span className="selected-image-badge">当前主图</span> : null}
      </button>
      <div className="image-card-body">
        <div className="image-prompt"><ClampText>{image.prompt}</ClampText></div>
        {imagePixels(image) ? <small>实际尺寸 {imagePixels(image)}</small> : null}
        <div className="card-actions">
          <a className="icon-button" href={image.url} download title="下载">
            <Download size={15} aria-hidden="true" />
            <span className="action-label">下载</span>
          </a>
          <button className="icon-button" type="button" onClick={() => onCopy(image.prompt)} title="复制 prompt">
            <Copy size={15} aria-hidden="true" />
            <span className="action-label">复制</span>
          </button>
          <button className="icon-button" type="button" onClick={() => void onRegenerate(image)} disabled={pending} title="再生成">
            <RefreshCw size={15} aria-hidden="true" />
            <span className="action-label">再生成</span>
          </button>
          <button className="icon-button" type="button" onClick={() => onEdit(image)} title="用这张图生成">
            <Pencil size={15} aria-hidden="true" />
            <span className="action-label">改图</span>
          </button>
          <button className="icon-button" type="button" onClick={() => onSaveTemplate(image)} title="保存为模板">
            <Save size={15} aria-hidden="true" />
            <span className="action-label">存模板</span>
          </button>
        </div>
        <button className={clsx("button select-source-button", selected && "selected")} type="button" aria-pressed={selected} onClick={() => onSelect(image)}>
          {selected ? "已设为主图，点击取消" : "设为主图"}
        </button>
        <ActionMessage anchor={imageAnchor(image)} />
      </div>
    </article>
  );
}

function SourceReferencePreviewList({ images }: { images: PublicSourceImage[] }) {
  if (images.length === 0) return null;
  if (images.length === 1) return <SourceReferencePreview image={images[0]} />;
  return (
    <div className="message-reference-grid" aria-label={`参考图 ${images.length} 张`}>
      {images.map((image, index) => (
        <SourceReferencePreview key={`${image.id}-${index}`} image={image} label={`参考图 ${index + 1}`} />
      ))}
    </div>
  );
}

function SourceReferencePreview({ image, label = "参考图" }: { image: PublicSourceImage; label?: string }) {
  return (
    <div className="message-reference-card">
      <img src={image.url} alt={image.originalName ?? label} />
      <div>
        <span>{label}</span>
        <small>{image.originalName ?? image.mimeType ?? "上传图片"}</small>
      </div>
    </div>
  );
}

function displayMessageContent(content: string): string {
  if (!content.startsWith("生成失败：")) {
    return content;
  }

  return `生成失败：${compactErrorMessage(content.replace(/^生成失败：\s*/, ""))}`;
}

function compactErrorMessage(value: string | null | undefined): string {
  if (!value) {
    return "";
  }

  if (value.includes("524") || /timeout occurred/i.test(value)) {
    return "模型接口超时（524）：上游生成服务响应太慢，请稍后重试，或在管理员后台降低并发请求数。";
  }

  return value
    .replace(/<script[\s\S]*?<\/script>/gi, " ")
    .replace(/<style[\s\S]*?<\/style>/gi, " ")
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 220);
}
