"use client";

import { useState } from "react";
import { Save, Wand2 } from "lucide-react";
import { conservativeCapabilities, isPlainObject, normalizeCapabilities, resolutionTiers } from "@/lib/model-capabilities";
import type { ModelCapabilities, SizeMode } from "@/lib/model-capabilities";
import { priceAxes, suggestPrice, supportsUsagePricing } from "@/lib/pricing";
import type { ModelPrice, PriceSettings, UpstreamPricing } from "@/lib/pricing";
import { PriceEditor } from "./PriceEditor";
import { modelSource } from "@/lib/model-source";
import { displayNameForModel, resolveModelPreset } from "@/lib/model-presets";
import { WrapInput } from "@/components/ui/WrapInput";
import type { ImageModel, ImageModelChannelBinding, PublicImageProviderChannel } from "@/lib/types";

export interface ModelDraft {
  id: string | null;
  apiModel: string;
  displayName: string;
  vendor: string;
  description: string;
  enabled: boolean;
  isDefault: boolean;
  costPerImage: number;
  capabilities: ModelCapabilities;
  channels: ImageModelChannelBinding[];
  sourceLabel: string | null;
  /** 新模型为 null：不修改则由服务端按成本自动定价 */
  price: ModelPrice | null;
  pricing: UpstreamPricing | null;
}

const sizeModeLabels: Record<SizeMode, string> = {
  openai: "固定尺寸列表（1024x1024）",
  aspect_ratio: "宽高比列表（16:9）",
  pixels: "自由像素（按比例换算）",
  ratio: "仅形状（发送宽x高，像素由供应商决定）",
  none: "不支持尺寸参数",
};

export function emptyModelDraft(costPerImage: number): ModelDraft {
  return {
    id: null,
    apiModel: "",
    displayName: "",
    vendor: "",
    description: "",
    enabled: true,
    isDefault: false,
    costPerImage,
    capabilities: conservativeCapabilities,
    channels: [],
    sourceLabel: null,
    price: null,
    pricing: null,
  };
}

export function draftFromModel(model: ImageModel): ModelDraft {
  const { price } = model;
  const { apiModel, capabilities, channels, costPerImage, description, displayName, enabled, id, isDefault, sourceLabel, vendor } = model;
  return { apiModel, capabilities, channels, costPerImage, description, displayName, enabled, id, isDefault, price, pricing: model.gateway?.pricing ?? null, sourceLabel, vendor };
}

function splitList(value: string): string[] {
  return value.split(/[\s,，、]+/).filter(Boolean);
}

export function ModelEditor({
  initial,
  channels,
  priceSettings,
  saving,
  onSave,
  onCancel,
}: {
  initial: ModelDraft;
  channels: PublicImageProviderChannel[];
  priceSettings: PriceSettings;
  saving: boolean;
  onSave: (body: unknown) => Promise<void>;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [sizesText, setSizesText] = useState(initial.capabilities.sizes.join(", "));
  const [qualitiesText, setQualitiesText] = useState(initial.capabilities.qualities.join(", "));
  const [extraText, setExtraText] = useState(JSON.stringify(initial.capabilities.extraParams, null, 2));
  const [error, setError] = useState("");
  const { capabilities } = draft;
  const preset = resolveModelPreset(draft.apiModel);
  // 定价表和档位选项跟随正在编辑的尺寸、画质，而不是已保存的值
  const editing = normalizeCapabilities({ ...capabilities, sizes: splitList(sizesText), qualities: splitList(qualitiesText) });
  const feasibleTiers = normalizeCapabilities({ ...editing, resolutions: [...resolutionTiers] }).resolutions;
  const axes = priceAxes(editing);

  function update(patch: Partial<ModelDraft>): void {
    setDraft((current) => ({ ...current, ...patch }));
  }

  function updateCapabilities(patch: Partial<ModelCapabilities>): void {
    setDraft((current) => ({ ...current, capabilities: { ...current.capabilities, ...patch } }));
  }

  function applyPreset(): void {
    update({
      displayName: draft.displayName || displayNameForModel(draft.apiModel),
      vendor: draft.vendor || preset.vendor,
      description: draft.description || preset.description,
    });
    updateCapabilities({ ...preset.capabilities, extraParams: capabilities.extraParams });
    setSizesText(preset.capabilities.sizes.join(", "));
    setQualitiesText(preset.capabilities.qualities.join(", "));
  }

  function toggleChannel(channelId: string, checked: boolean): void {
    update({
      channels: checked
        ? [...draft.channels, { channelId, upstreamModel: null }]
        : draft.channels.filter((binding) => binding.channelId !== channelId),
    });
  }

  async function submit(): Promise<void> {
    setError("");
    let extraParams: unknown;
    try {
      extraParams = extraText.trim() ? JSON.parse(extraText) : {};
    } catch {
      setError("附加参数不是合法的 JSON");
      return;
    }
    if (!isPlainObject(extraParams)) {
      setError("附加参数必须是 JSON 对象");
      return;
    }
    const { id: _id, price, pricing: _pricing, ...body } = draft;
    void _id;
    void _pricing;
    await onSave({
      ...body,
      ...(price ? { price } : {}),
      displayName: draft.displayName.trim() || displayNameForModel(draft.apiModel.trim()),
      // 渠道删除后遗留的绑定随保存一起清理
      channels: draft.channels.filter((binding) => channels.some((channel) => channel.id === binding.channelId)),
      capabilities: {
        ...capabilities,
        sizes: splitList(sizesText),
        qualities: splitList(qualitiesText),
        extraParams,
      },
    });
  }

  return (
    <div className="settings-subsection">
      <h3>{draft.id ? `编辑模型：${initial.displayName}` : "添加模型"}</h3>
      <div className="field-row">
        <label className="field">
          <span>API 模型名</span>
          <WrapInput value={draft.apiModel} onChange={(apiModel) => update({ apiModel })} placeholder="与渠道 /models 返回的名称一致" />
        </label>
        <label className="field">
          <span>显示名称</span>
          <WrapInput value={draft.displayName} onChange={(displayName) => update({ displayName })} placeholder={displayNameForModel(draft.apiModel)} />
        </label>
      </div>
      <div className="field-row">
        <label className="field">
          <span>厂商</span>
          <WrapInput value={draft.vendor} onChange={(vendor) => update({ vendor })} />
        </label>
        <label className="field">
          <span>单张成本（美元）</span>
          <input className="input" type="number" min={0} step="any" value={draft.costPerImage} onChange={(event) => update({ costPerImage: Number(event.target.value) })} />
        </label>
      </div>
      <label className="field">
        <span>来源标签</span>
        <WrapInput value={draft.sourceLabel ?? ""} maxLength={40} onChange={(value) => update({ sourceLabel: value || null })} placeholder={`自动：${modelSource({ ...draft, sourceLabel: null }, channels) || "无"}`} />
        <span className="field-hint">显示在模型名称后面，用来区分同名模型。留空时跟随绑定渠道的名称。</span>
      </label>
      <label className="field">
        <span>简介（显示在用户的模型选择框下方）</span>
        <WrapInput value={draft.description} maxLength={200} onChange={(description) => update({ description })} />
      </label>
      <div className="model-catalog-actions">
        <button className="button subtle" type="button" onClick={applyPreset} disabled={!draft.apiModel.trim()}>
          <Wand2 size={14} aria-hidden="true" />
          套用内置能力预设
        </button>
        <span className="field-hint">
          {preset.presetId ? `已识别：${preset.vendor}。${preset.hint ?? ""}` : "未识别的模型使用保守默认值：仅提示词和 1:1 尺寸。"}
        </span>
      </div>

      <div className="model-editor-flags">
        <label><input type="checkbox" checked={draft.enabled} onChange={(event) => update({ enabled: event.target.checked })} />启用</label>
        <label><input type="checkbox" checked={draft.isDefault} onChange={(event) => update({ isDefault: event.target.checked })} />默认模型</label>
        <label><input type="checkbox" checked={capabilities.textToImage} onChange={(event) => updateCapabilities({ textToImage: event.target.checked })} />文生图</label>
        <label>
          <input
            type="checkbox"
            checked={capabilities.imageEdit}
            onChange={(event) =>
              updateCapabilities({
                imageEdit: event.target.checked,
                maxReferenceImages: event.target.checked ? Math.max(1, capabilities.maxReferenceImages) : 0,
              })
            }
          />
          图生图
        </label>
        <label><input type="checkbox" checked={capabilities.promptHints} onChange={(event) => updateCapabilities({ promptHints: event.target.checked })} />在提示词中附带参考/风格强度</label>
      </div>

      <div className="field-row">
        <label className="field">
          <span>最大参考图数</span>
          <input className="input" type="number" min={capabilities.imageEdit ? 1 : 0} max={16} value={capabilities.maxReferenceImages} disabled={!capabilities.imageEdit} onChange={(event) => updateCapabilities({ maxReferenceImages: Number(event.target.value) })} />
        </label>
        <label className="field">
          <span>多图字段名</span>
          <select className="select" value={capabilities.referenceImageField} disabled={!capabilities.imageEdit} onChange={(event) => updateCapabilities({ referenceImageField: event.target.value as ModelCapabilities["referenceImageField"] })}>
            <option value="image[]">image[]（OpenAI 标准）</option>
            <option value="image">image（重复字段，旧网关）</option>
          </select>
        </label>
      </div>
      <div className="field-row">
        <label className="field">
          <span>单次请求最大张数 n</span>
          <input className="input" type="number" min={1} max={10} value={capabilities.maxN} onChange={(event) => updateCapabilities({ maxN: Number(event.target.value) })} />
          <span className="field-hint">为 1 时不发送 n；用户选择更多张数时自动拆成多次请求。</span>
        </label>
        <label className="field">
          <span>可选画质 quality</span>
          <WrapInput value={qualitiesText} onChange={setQualitiesText} placeholder="留空表示不支持，例如 low, medium, high" />
        </label>
      </div>
      <div className="field-row">
        <label className="field">
          <span>尺寸模式</span>
          <select
            className="select"
            value={capabilities.sizeMode}
            onChange={(event) => {
              const sizeMode = event.target.value as SizeMode;
              updateCapabilities({ sizeMode, sizeParam: sizeMode === "aspect_ratio" ? "aspect_ratio" : "size" });
            }}
          >
            {Object.entries(sizeModeLabels).map(([value, label]) => (
              <option key={value} value={value}>{label}</option>
            ))}
          </select>
        </label>
        {capabilities.sizeMode !== "none" ? (
          <label className="field">
            <span>尺寸请求字段</span>
            <input className="input" value={capabilities.sizeParam} onChange={(event) => updateCapabilities({ sizeParam: event.target.value })} />
          </label>
        ) : null}
      </div>
      {capabilities.sizeMode === "openai" || capabilities.sizeMode === "aspect_ratio" ? (
        <label className="field">
          <span>可用尺寸</span>
          <WrapInput value={sizesText} onChange={setSizesText} placeholder={capabilities.sizeMode === "openai" ? "1024x1024, 1536x1024" : "1:1, 16:9, 9:16"} />
        </label>
      ) : null}
      {capabilities.sizeMode === "pixels" || capabilities.sizeMode === "ratio" ? (
        <div className="field-row">
          {([
            ["targetPixels", "目标总像素"],
            ["minEdge", "最短边"],
            ["maxEdge", "最长边"],
            ["multipleOf", "边长倍数"],
            ["minPixels", "最小总像素（0 不限）"],
            ["maxPixels", "最大总像素（0 不限）"],
            ["maxAspectRatio", "最大长宽比（0 不限）"],
          ] as const).map(([key, label]) => (
            <label className="field" key={key}>
              <span>{label}</span>
              <input className="input" type="number" min={0} value={capabilities.pixels[key]} onChange={(event) => updateCapabilities({ pixels: { ...capabilities.pixels, [key]: Number(event.target.value) } })} />
            </label>
          ))}
        </div>
      ) : null}

      {feasibleTiers.length > 0 || capabilities.sizeMode === "pixels" ? (
        <div className="field">
          <span className="field-label">用户可选的分辨率</span>
          <div className="model-editor-flags">
            {feasibleTiers.map((tier) => (
              <label key={tier}>
                <input
                  type="checkbox"
                  checked={capabilities.resolutions.includes(tier)}
                  onChange={(event) =>
                    updateCapabilities({
                      resolutions: resolutionTiers.filter((item) => (item === tier ? event.target.checked : capabilities.resolutions.includes(item))),
                    })
                  }
                />
                {tier}
              </label>
            ))}
            {capabilities.sizeMode === "pixels" ? (
              <label><input type="checkbox" checked={capabilities.customSize} onChange={(event) => updateCapabilities({ customSize: event.target.checked })} />允许自定义宽高</label>
            ) : null}
          </div>
          <span className="field-hint">按总像素划分：1K 约 160 万以内，2K 约 420 万以内，更大为 4K。只列出当前尺寸规则能输出的档位。</span>
        </div>
      ) : null}

      <div className="field">
        <span className="field-label">价格</span>
        {draft.price ? (
          <PriceEditor
            price={draft.price}
            qualities={axes.qualities}
            tiers={axes.tiers}
            pricing={draft.pricing}
            settings={priceSettings}
            usageAvailable={supportsUsagePricing(editing, draft.pricing)}
            onChange={(price) => update({ price })}
            onSuggest={() => update({ price: suggestPrice(editing, draft.pricing, draft.costPerImage, priceSettings, draft.price?.referenceSurcharge) })}
          />
        ) : (
          <div className="model-catalog-actions">
            <span className="field-hint">保存时按成本自动定价。</span>
            <button className="button subtle" type="button" onClick={() => update({ price: suggestPrice(editing, null, draft.costPerImage, priceSettings) })}>现在设置</button>
          </div>
        )}
      </div>

      <label className="field">
        <span>附加参数（JSON，合并进请求体）</span>
        <textarea className="textarea model-editor-code" value={extraText} spellCheck={false} onChange={(event) => setExtraText(event.target.value)} />
        <span className="field-hint">用于供应商专用参数，例如 {'{"output_format": "webp"}'}。model、prompt、n、image 由系统控制，不能覆盖。</span>
      </label>

      <div className="field">
        <span className="field-label">服务渠道</span>
        <span className="field-hint">全部不勾选表示任意启用的渠道都可用，按优先级依次尝试。渠道内模型名不同时可单独填写。</span>
        {channels.map((channel) => {
          const binding = draft.channels.find((item) => item.channelId === channel.id);
          return (
            <div className="model-sync-item" key={channel.id}>
              <label className="model-sync-item">
                <input type="checkbox" checked={Boolean(binding)} onChange={(event) => toggleChannel(channel.id, event.target.checked)} />
                {channel.name}
              </label>
              {binding ? (
                <WrapInput
                  aria-label={`${channel.name} 的上游模型名`}
                  value={binding.upstreamModel ?? ""}
                  placeholder={draft.apiModel || "上游模型名"}
                  onChange={(value) =>
                    update({
                      channels: draft.channels.map((item) =>
                        item.channelId === channel.id ? { ...item, upstreamModel: value || null } : item,
                      ),
                    })
                  }
                />
              ) : null}
            </div>
          );
        })}
      </div>

      {error ? <div className="toast-line error">{error}</div> : null}
      <div className="model-catalog-actions">
        <button className="button primary" type="button" onClick={() => void submit()} disabled={saving || !draft.apiModel.trim()}>
          <Save size={16} aria-hidden="true" />
          {saving ? "保存中" : "保存模型"}
        </button>
        <button className="button subtle" type="button" onClick={onCancel} disabled={saving}>取消</button>
      </div>
    </div>
  );
}
