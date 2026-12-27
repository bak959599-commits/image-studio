"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { useAccount } from "@/components/account-context";
import { apiJson, errorText } from "@/components/client-api";
import { ClampText } from "@/components/ui/ClampText";
import { SelectMenu } from "@/components/ui/SelectMenu";
import type { SelectMenuOption } from "@/components/ui/SelectMenu";
import { allowsAuto, hasPriceMatrix, priceRange, pricedQualities, quotePrice, usageRange } from "@/lib/pricing";
import { supportsMode } from "@/lib/model-capabilities";
import type { PublicModelCapabilities } from "@/lib/model-capabilities";
import type { GenerationMode, ImageModelCatalogStatus, PublicImageModel, PublicImageModelCatalog } from "@/lib/types";

const storageKey = "image-studio:model";

export const qualityLabels: Record<string, string> = {
  low: "低（更快更省）",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最高（最贵）",
  standard: "标准",
  hd: "高清",
};

export interface ImageModelsState {
  loaded: boolean;
  status: ImageModelCatalogStatus | null;
  error: string;
  models: PublicImageModel[];
  promptOptimizerEnabled: boolean;
  maxUploadMb: number | null;
  selectedModel: PublicImageModel | null;
  selectModel: (id: string) => void;
  /** 当前模型支持该模式时返回当前模型，否则返回第一个支持的模型 */
  findModelForMode: (mode: GenerationMode) => PublicImageModel | null;
  /** 优先使用历史任务的原模型；已下线或不支持时退回可用模型 */
  resolveModel: (id: string | null, mode: GenerationMode) => PublicImageModel | null;
}

function readStoredModelId(): string {
  try {
    return window.localStorage.getItem(storageKey) ?? "";
  } catch {
    return "";
  }
}

export function useImageModels(): ImageModelsState {
  const [catalog, setCatalog] = useState<PublicImageModelCatalog | null>(null);
  const [error, setError] = useState("");
  const [selectedId, setSelectedId] = useState("");

  useEffect(() => {
    setSelectedId(readStoredModelId());
    apiJson<PublicImageModelCatalog>("/api/image-models")
      .then(setCatalog)
      .catch((caught: unknown) => setError(errorText(caught, "模型列表加载失败")));
  }, []);

  const models = useMemo(() => catalog?.models ?? [], [catalog]);
  const selectedModel = useMemo(
    () => models.find((model) => model.id === selectedId) ?? models.find((model) => model.isDefault) ?? models[0] ?? null,
    [models, selectedId],
  );

  const selectModel = useCallback((id: string) => {
    setSelectedId(id);
    try {
      window.localStorage.setItem(storageKey, id);
    } catch {
      // 隐私模式下无法持久化，仅本次生效。
    }
  }, []);

  const findModelForMode = useCallback(
    (mode: GenerationMode) =>
      selectedModel && supportsMode(mode, selectedModel.capabilities)
        ? selectedModel
        : models.find((model) => supportsMode(mode, model.capabilities)) ?? null,
    [models, selectedModel],
  );

  const resolveModel = useCallback(
    (id: string | null, mode: GenerationMode) =>
      models.find((model) => model.id === id && supportsMode(mode, model.capabilities)) ?? findModelForMode(mode),
    [findModelForMode, models],
  );

  return {
    loaded: catalog !== null || error !== "",
    status: catalog?.status ?? null,
    error,
    models,
    promptOptimizerEnabled: catalog?.promptOptimizerEnabled ?? false,
    maxUploadMb: catalog?.maxUploadMb ?? null,
    selectedModel,
    selectModel,
    findModelForMode,
    resolveModel,
  };
}

function capabilitySummary(capabilities: PublicModelCapabilities): string {
  if (!capabilities.imageEdit) {
    return "仅文生图";
  }
  const references = `最多 ${capabilities.maxReferenceImages} 张参考图`;
  return capabilities.textToImage ? `文生图 / 图生图 · ${references}` : `仅图生图 · ${references}`;
}

/** 名称、来源、价格和能力分两行显示；按来源分组，因为同名模型可能来自不同渠道，成本和质量不同 */
function modelOptions(models: PublicImageModel[], creditUnit: string): SelectMenuOption[] {
  const sources = Array.from(new Set(models.map((model) => model.source)));
  return sources.flatMap((source) =>
    models
      .filter((model) => model.source === source)
      .map((model) => {
        // label 是“名称 · 来源”，来源也相同时后面还有用于区分的厂商或 API 名称
        const origin = model.label.startsWith(model.displayName)
          ? model.label.slice(model.displayName.length).replace(/^ · /, "")
          : source;
        return {
          value: model.id,
          label: model.displayName,
          detail: [
            origin,
            priceRange(model.price, creditUnit, usageRange(model.price, model.capabilities, model.usageRates)),
            capabilitySummary(model.capabilities),
          ].filter(Boolean).join(" · "),
          group: source || "其他",
        };
      }),
  );
}

export function ImageModelPicker({ id, state }: { id: string; state: ImageModelsState }) {
  const { error, loaded, models, selectedModel, selectModel, status } = state;
  const { creditUnit } = useAccount();
  const options = useMemo(() => modelOptions(models, creditUnit), [creditUnit, models]);

  if (loaded && !selectedModel) {
    return (
      <div className="model-empty-notice" role="status">
        <strong>{status === "no_channel" ? "未配置渠道" : status === "no_model" ? "未配置可用模型" : "模型列表加载失败"}</strong>
        <span>
          {error ||
            (status === "no_channel"
              ? "暂时无法生成图片，请管理员在后台「模型与接口」中添加渠道。"
              : "暂时无法生成图片，请管理员在后台「模型与接口」中添加或同步模型。")}
        </span>
      </div>
    );
  }

  return (
    <div className="field">
      <label htmlFor={id}>模型</label>
      <SelectMenu id={id} value={selectedModel?.id ?? ""} options={options} onChange={selectModel} placeholder="加载中..." disabled={!loaded} />
      {selectedModel?.description ? (
        <div className="model-picker-description">
          <ClampText lines={3}>{selectedModel.description}</ClampText>
        </div>
      ) : null}
    </div>
  );
}

export function QualityField({
  id,
  model,
  value,
  size,
  resolution,
  onChange,
}: {
  id: string;
  model: PublicImageModel | null;
  value: string;
  /** 所选比例和分辨率决定每档画质的单价 */
  size: string;
  resolution: string;
  onChange: (value: string) => void;
}) {
  const { creditUnit } = useAccount();
  const capabilities = model?.capabilities;
  if (!model || !capabilities || capabilities.qualities.length === 0) {
    return null;
  }
  const { price } = model;
  const option = (quality: string, label: string): SelectMenuOption => {
    // 按量计费时只在生成按钮旁显示当前选择的报价
    const quote = hasPriceMatrix(price)
      ? quotePrice(price, capabilities, { size, resolution, quality: quality || null, quantity: 1, referenceCount: 0, textTokens: 0 })
      : null;
    return { value: quality, label, detail: quote?.error === null ? `${quote.perImage} ${creditUnit}/张` : undefined };
  };
  const options = [
    ...(allowsAuto(price) ? [option("", "自动")] : []),
    ...pricedQualities(price, capabilities).map((quality) => option(quality, qualityLabels[quality] ?? quality)),
  ];
  return (
    <div className="field">
      <label htmlFor={id}>画质</label>
      <SelectMenu id={id} value={value} options={options} onChange={onChange} />
    </div>
  );
}
