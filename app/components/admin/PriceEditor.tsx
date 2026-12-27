"use client";

import type { CSSProperties } from "react";
import { Wand2 } from "lucide-react";
import { qualityLabels } from "@/components/image-models";
import { SelectMenu } from "@/components/ui/SelectMenu";
import { tierOfSize } from "@/lib/model-capabilities";
import type { ResolutionTier } from "@/lib/model-capabilities";
import { creditsPerUsd, formatYuan, hasPriceMatrix, priceCellKey, upstreamCost, usageParts, usageRates, usdToCredits, wholeCredits } from "@/lib/pricing";
import type { ModelPrice, PriceSettings, UpstreamPricing } from "@/lib/pricing";

const tierNotes: Record<ResolutionTier, string> = { "1K": "≤160 万像素", "2K": "≤420 万像素", "4K": "更大" };

type PriceMode = "flat" | "matrix" | "usage";
const previewSizes = ["1024x1024", "768x1360", "1024x1536", "2048x2048", "2560x1440", "3840x2160"];
const previewTextTokens = 250;

/** 按当前汇率和加价列出几种常用尺寸的报价，便于管理员核对 */
function UsagePreview({ pricing, qualities, settings, tiers }: {
  pricing: UpstreamPricing | null;
  qualities: string[];
  settings: PriceSettings;
  tiers: ResolutionTier[];
}) {
  const rates = usageRates(pricing, settings);
  if (!rates) {
    return <span className="field-hint error-text">渠道没有公布 token 公式，用户暂时无法使用这个模型。请从渠道同步并刷新，或换一种计价方式。</span>;
  }
  const sizes = previewSizes.filter((size) => tiers.some((tier) => tier === tierOfSize(size)));
  return (
    <>
      <div className="admin-table-wrap">
        <table className="price-matrix" style={columnsStyle(qualities.length)}>
          <thead>
            <tr>
              <th>尺寸</th>
              {qualities.map((quality) => <th key={quality}>{qualityLabels[quality] ?? quality}</th>)}
            </tr>
          </thead>
          <tbody>
            {sizes.map((size) => {
              const [width, height] = size.split("x").map(Number);
              return (
                <tr key={size}>
                  <th>{width}×{height}</th>
                  {qualities.map((quality) => {
                    const parts = usageParts(rates, { quality, width, height, textTokens: previewTextTokens });
                    const credits = parts && wholeCredits(parts.image + parts.text);
                    return (
                      <td key={quality} data-label={qualityLabels[quality] ?? quality}>
                        {credits === null ? "未开放" : `${credits} 积分`}
                        {credits === null ? null : <small>≈{formatYuan(credits)}</small>}
                      </td>
                    );
                  })}
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <span className="field-hint">
        生成一张图片的预计费用，按约 {previewTextTokens} token 的提示词计算。费用 = 上游成本 × 汇率 {settings.usdCnyRate} × 加价 {settings.priceMarkup}，
        即每 1 美元成本收 {Math.round(creditsPerUsd(settings))} 积分；完成后按上游返回的实际成本结算，不超过预计费用。汇率和加价在站点设置修改。
      </span>
    </>
  );
}

/** 手机上每行的格数；超过 4 个时换行，仍然按列对齐 */
function columnsStyle(count: number): CSSProperties {
  return { "--price-columns": Math.min(count, 4) } as CSSProperties;
}

function parsePrice(value: string): number | null {
  const parsed = Number(value);
  return value.trim() !== "" && Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
}

/** 统一价、“画质 × 分辨率”定价表，或按量计费。单个模型和批量修改共用 */
export function PriceEditor({
  price,
  qualities,
  tiers,
  pricing,
  settings,
  usageAvailable = false,
  onChange,
  onSuggest,
}: {
  price: ModelPrice;
  qualities: string[];
  tiers: ResolutionTier[];
  /** 网关公布的上游价格；没有时不显示成本 */
  pricing: UpstreamPricing | null;
  settings: PriceSettings;
  /** 模型的渠道是否公布了按量计费所需的数据 */
  usageAvailable?: boolean;
  onChange: (price: ModelPrice) => void;
  onSuggest?: () => void;
}) {
  const matrix = hasPriceMatrix(price);
  const mode: PriceMode = price.usage ? "usage" : matrix ? "matrix" : "flat";
  const modes = [
    { value: "flat", label: "统一价", detail: "每张相同" },
    { value: "matrix", label: "按画质和分辨率定价", detail: "每个组合单独填写" },
    ...(usageAvailable || price.usage ? [{ value: "usage", label: "按量计费", detail: "上游实际成本 × 加价，生成前显示预计费用" }] : []),
  ];

  function setMode(next: PriceMode): void {
    if (next === "usage") {
      onChange({ ...price, usage: true }); // 原来的价格保留，方便切换回来
    } else if (next === "matrix" && Object.keys(price.cells).length > 0) {
      onChange({ ...price, usage: false });
    } else {
      const cells = Object.fromEntries(qualities.flatMap((quality) => tiers.map((tier) => [priceCellKey(quality, tier), price.base])));
      onChange({ ...price, usage: false, cells: next === "matrix" ? cells : {}, auto: null });
    }
  }

  function setCell(key: string, value: string): void {
    const parsed = parsePrice(value);
    const cells = { ...price.cells };
    if (parsed === null) {
      delete cells[key];
    } else {
      cells[key] = parsed;
    }
    onChange({ ...price, cells }); // 全部清空后回到统一价
  }

  return (
    <div className="field price-editor">
      <div className="field-row">
        <div className="field">
          <span className="field-label">计价方式</span>
          <SelectMenu aria-label="计价方式" value={mode} options={modes} onChange={(value) => setMode(value as PriceMode)} />
        </div>
        {mode === "flat" ? (
          <label className="field">
            <span>每张单价（积分）</span>
            <input className="input" type="number" min={0} step="any" value={price.base} onChange={(event) => onChange({ ...price, base: parsePrice(event.target.value) ?? 0 })} />
            <span className={price.base === 0 ? "field-hint error-text" : "field-hint"}>
              {price.base === 0 ? "0 表示免费，用户可以不限量使用" : `≈${formatYuan(price.base)}`}
            </span>
          </label>
        ) : null}
        <label className="field">
          <span>{price.usage ? "每张参考图预估（积分）" : "每张参考图附加费（积分）"}</span>
          <input className="input" type="number" min={0} step="any" value={price.referenceSurcharge} onChange={(event) => onChange({ ...price, referenceSurcharge: parsePrice(event.target.value) ?? 0 })} />
          <span className="field-hint">
            {price.usage
              ? "上游没有公布参考图的计费公式。这里只影响预计费用，实际按用量结算；填得过低时，超出的成本由你承担。"
              : "图生图时按参考图数量收取，每个任务一次。"}
          </span>
        </label>
      </div>

      {price.usage ? <UsagePreview pricing={pricing} qualities={qualities} settings={settings} tiers={tiers} /> : null}

      {matrix ? (
        <>
          <div className="admin-table-wrap">
            <table className="price-matrix" style={columnsStyle(tiers.length)}>
              <thead>
                <tr>
                  <th>画质</th>
                  {tiers.map((tier) => <th key={tier}>{tier} <small>{tierNotes[tier]}</small></th>)}
                </tr>
              </thead>
              <tbody>
                {qualities.map((quality) => (
                  <tr key={quality || "default"}>
                    <th>{quality ? qualityLabels[quality] ?? quality : "默认"}</th>
                    {tiers.map((tier) => {
                      const key = priceCellKey(quality, tier);
                      const cost = upstreamCost(pricing, quality, tier);
                      return (
                        <td key={tier} data-label={tier}>
                          <input className="input" type="number" min={0} step="any" aria-label={`${quality || "默认"} ${tier} 价格`} value={price.cells[key] ?? ""} placeholder="未开放" onChange={(event) => setCell(key, event.target.value)} />
                          {cost ? (
                            <small>
                              成本 ${cost.usd.toFixed(4)} ≈ {usdToCredits(cost.usd, settings.usdCnyRate)} 积分{cost.estimated ? "（推算）" : ""}
                            </small>
                          ) : null}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <span className="field-hint">留空的组合不开放给用户选择；填 0 表示免费。</span>
          <label className="model-sync-item">
            <input type="checkbox" checked={price.auto !== null} onChange={(event) => onChange({ ...price, auto: event.target.checked ? Math.max(...Object.values(price.cells)) : null })} />
            <span className="item-text">允许“自动”画质和“不限制”尺寸</span>
            {price.auto !== null ? (
              <input className="input" type="number" min={0} step="any" aria-label="自动时的单价" value={price.auto} onChange={(event) => onChange({ ...price, auto: parsePrice(event.target.value) ?? 0 })} />
            ) : null}
          </label>
          <span className="field-hint">
            自动时由上游决定画质和尺寸，成本可能相差近十倍，因此默认关闭；开启时需要单独定价。
          </span>
        </>
      ) : null}

      {onSuggest && !price.usage ? (
        <div className="model-catalog-actions">
          <button className="button subtle" type="button" onClick={onSuggest}>
            <Wand2 size={14} aria-hidden="true" />
            按成本建议价格
          </button>
          <span className="field-hint">
            {pricing ? "取每档最贵的官方尺寸" : "按单张成本"} × 汇率 {settings.usdCnyRate} × 加价 {settings.priceMarkup}，可在站点设置修改。
          </span>
        </div>
      ) : null}
    </div>
  );
}
