"use client";

import { useMemo, useState } from "react";
import { Gauge, Save, Undo2, Wand2 } from "lucide-react";
import { resolutionTiers } from "@/lib/model-capabilities";
import { priceAxes, supportsUsagePricing } from "@/lib/pricing";
import type { ModelPrice, PriceSettings } from "@/lib/pricing";
import type { ImageModel } from "@/lib/types";
import { WrapInput } from "@/components/ui/WrapInput";
import { PriceEditor } from "./PriceEditor";

export interface BulkModelChanges {
  description?: string;
  costPerImage?: number;
  sourceLabel?: string | null;
  enabled?: boolean;
  price?: ModelPrice;
}

export interface BulkPriceOptions {
  autoPrice?: boolean;
  usagePricing?: boolean;
}

type BulkField = "description" | "costPerImage" | "sourceLabel";

/** 只提交勾选了“修改”的字段；输入内容时自动勾选 */
export function BulkModelEditor({
  models,
  priceSettings,
  saving,
  onApply,
  onClear,
}: {
  models: ImageModel[];
  priceSettings: PriceSettings;
  saving: boolean;
  onApply: (changes: BulkModelChanges, options?: BulkPriceOptions) => Promise<boolean>;
  onClear: () => void;
}) {
  const count = models.length;
  const [values, setValues] = useState<Record<BulkField, string>>({ description: "", costPerImage: "", sourceLabel: "" });
  const [active, setActive] = useState<BulkField[]>([]);
  const [status, setStatus] = useState<"" | "enabled" | "disabled">("");
  const [price, setPrice] = useState<ModelPrice | null>(null);
  const costInvalid = active.includes("costPerImage") && !(values.costPerImage.trim() !== "" && Number(values.costPerImage) >= 0);

  // 以定价最完整的模型为起点，它通常支持的画质也最多
  const template = models.reduce((best, model) =>
    Object.keys(model.price.cells).length > Object.keys(best.price.cells).length ? model : best,
  );

  // 定价表覆盖所选模型的全部画质和档位；某个模型不支持的格子不会被用到
  const axes = useMemo(() => {
    const all = models.map((model) => priceAxes(model.capabilities));
    return {
      qualities: Array.from(new Set(all.flatMap((item) => item.qualities))),
      tiers: resolutionTiers.filter((tier) => all.some((item) => item.tiers.includes(tier))),
    };
  }, [models]);

  function edit(field: BulkField, value: string): void {
    setValues((current) => ({ ...current, [field]: value }));
    setActive((current) => (current.includes(field) ? current : [...current, field]));
  }

  function toggle(field: BulkField): void {
    setActive((current) => (current.includes(field) ? current.filter((item) => item !== field) : [...current, field]));
  }

  async function apply(): Promise<void> {
    const done = await onApply({
      ...(active.includes("description") ? { description: values.description } : {}),
      ...(active.includes("costPerImage") ? { costPerImage: Number(values.costPerImage) } : {}),
      ...(active.includes("sourceLabel") ? { sourceLabel: values.sourceLabel.trim() || null } : {}),
      ...(status ? { enabled: status === "enabled" } : {}),
      ...(price ? { price } : {}),
    });
    if (done) {
      setActive([]);
      setStatus("");
      setPrice(null);
    }
  }

  function autoPrice(): void {
    if (window.confirm(`按各自的上游成本为 ${count} 个模型重新定价？现有价格会被覆盖。`)) {
      void onApply({}, { autoPrice: true });
    }
  }

  const unsupported = models.filter((model) => !supportsUsagePricing(model.capabilities, model.gateway?.pricing));
  const usageCount = models.filter((model) => model.price.usage).length;

  function setUsagePricing(usagePricing: boolean): void {
    const question = usagePricing
      ? `把 ${count} 个模型切换为按量计费？用户生成前看到预计费用，完成后按上游实际成本 × 汇率 ${priceSettings.usdCnyRate} × 加价 ${priceSettings.priceMarkup} 结算。原来的价格会保留，可以随时恢复。`
      : `把 ${usageCount} 个按量计费的模型恢复为原来的价格？`;
    if (window.confirm(question)) {
      void onApply({}, { usagePricing });
    }
  }

  const fields: Array<{ key: BulkField; label: string; placeholder: string; type?: string; maxLength?: number }> = [
    { key: "description", label: "简介", placeholder: "例如：官方直连，画质稳定，按张计费", maxLength: 200 },
    { key: "costPerImage", label: "单张成本（美元）", placeholder: "0.04", type: "number" },
    { key: "sourceLabel", label: "来源标签", placeholder: "留空则恢复为渠道名称", maxLength: 40 },
  ];

  return (
    <div className="settings-subsection bulk-editor">
      <h3>批量修改已选的 {count} 个模型</h3>
      <div className="bulk-editor-fields">
        {fields.map(({ key, label, ...input }) => (
          <div className="field" key={key}>
            <label className="model-sync-item">
              <input type="checkbox" checked={active.includes(key)} onChange={() => toggle(key)} />
              <span className="item-text">修改{label}</span>
            </label>
            {input.type === "number" ? (
              <input className="input" aria-label={label} min={0} step="any" value={values[key]} onChange={(event) => edit(key, event.target.value)} {...input} />
            ) : (
              <WrapInput aria-label={label} value={values[key]} onChange={(value) => edit(key, value)} placeholder={input.placeholder} maxLength={input.maxLength} />
            )}
          </div>
        ))}
        <label className="field">
          <span>状态</span>
          <select className="select" value={status} onChange={(event) => setStatus(event.target.value as typeof status)}>
            <option value="">不修改</option>
            <option value="enabled">启用</option>
            <option value="disabled">停用</option>
          </select>
        </label>
      </div>
      <div className="field">
        <span className="field-label">计价方式</span>
        <div className="model-catalog-actions">
          <button className="button" type="button" onClick={() => setUsagePricing(true)} disabled={saving || unsupported.length > 0 || usageCount === count}>
            <Gauge size={14} aria-hidden="true" />
            切换为按量计费
          </button>
          <button className="button" type="button" onClick={() => setUsagePricing(false)} disabled={saving || usageCount === 0}>
            <Undo2 size={14} aria-hidden="true" />
            恢复为原来的价格
          </button>
        </div>
        <span className="field-hint">
          {unsupported.length > 0
            ? `以下模型没有用量计价数据，请先从渠道同步并刷新，或取消选择：${unsupported.map((model) => model.displayName).join("、")}`
            : `已选的模型中 ${usageCount} 个按量计费。切换只改变计价方式，各模型原来的价格会保留。`}
        </span>
      </div>
      <label className="model-sync-item">
        <input type="checkbox" checked={price !== null} onChange={(event) => setPrice(event.target.checked ? { ...template.price, usage: false } : null)} />
        <span className="item-text">修改价格（以「{template.displayName}」的价格为起点，应用到全部所选模型）</span>
      </label>
      {price ? (
        <PriceEditor price={price} qualities={axes.qualities} tiers={axes.tiers} pricing={template.gateway?.pricing ?? null} settings={priceSettings} onChange={setPrice} />
      ) : null}
      <div className="model-catalog-actions">
        <button className="button primary" type="button" onClick={() => void apply()} disabled={saving || costInvalid || (active.length === 0 && !status && !price)}>
          <Save size={16} aria-hidden="true" />
          应用到 {count} 个模型
        </button>
        <button className="button" type="button" onClick={autoPrice} disabled={saving}>
          <Wand2 size={14} aria-hidden="true" />
          按各自成本自动定价
        </button>
        <button className="button subtle" type="button" onClick={onClear}>取消选择</button>
        {costInvalid ? <span className="field-hint">请填写不小于 0 的成本。</span> : null}
      </div>
    </div>
  );
}
