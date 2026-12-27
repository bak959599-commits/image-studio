"use client";

import { useMemo } from "react";
import type { CSSProperties } from "react";
import Link from "next/link";
import { topUpLabel, useAccount } from "@/components/account-context";
import {
  customSizeError,
  isResolutionTier,
  resolveModelSize,
  showsSizeControl,
  sizeOptionPixels,
  supportedSizeOptions,
} from "@/lib/model-capabilities";
import type { PublicModelCapabilities, ResolutionTier } from "@/lib/model-capabilities";
import { imageSizeLabels } from "@/lib/image-options";
import type { ImageSizeOption } from "@/lib/image-options";
import { SelectMenu } from "@/components/ui/SelectMenu";
import { allowsAuto, coerceSelection, formatYuan, pricedTiers, quotePrice } from "@/lib/pricing";
import type { PriceQuote, PriceRequest, UsageParts } from "@/lib/pricing";
import { requestTextTokens } from "@/lib/image-request";
import type { RequestText } from "@/lib/image-request";
import type { PublicImageModel } from "@/lib/types";

const tierPixelNotes: Record<ResolutionTier, string> = { "1K": "约 160 万像素以内", "2K": "约 420 万像素以内", "4K": "约 420 万像素以上" };

/** 比例放在最前面，例如 "9:16 抖音封面" */
function ratioFirst(option: ImageSizeOption): string {
  return imageSizeLabels[option].replace(/^(.*) (\S+)$/, "$2 $1");
}

/** 自定义尺寸填写有误时返回原因 */
export function sizeProblem(model: PublicImageModel | null, resolution: string): string | null {
  return model && resolution !== "auto" && !isResolutionTier(resolution) ? customSizeError(resolution, model.capabilities) : null;
}

/** 提交任务时与模型相关的参数：收敛到模型支持的范围，并附带页面上显示的价格。text 必须与提交的内容一致，否则报价会与服务端不同 */
export function generationParams(
  model: PublicImageModel | null,
  request: { size: string; resolution?: string | null; quality?: string | null; quantity: number; referenceCount: number; text: RequestText },
) {
  if (!model) {
    return { modelId: null, size: request.size, resolution: "auto", quality: null };
  }
  const { quality, resolution, size } = coerceSelection(model.price, model.capabilities, request);
  const textTokens = requestTextTokens(request.text, model.capabilities);
  const quote = quotePrice(model.price, model.capabilities, { ...request, size, resolution, quality: quality || null, textTokens }, model.usageRates);
  return {
    modelId: model.id,
    size,
    resolution,
    quality: quality || null,
    expectedCredits: quote.error === null ? quote.total : null,
  };
}

export function SizeControls({
  id,
  model,
  size,
  resolution,
  quality,
  onSizeChange,
  onResolutionChange,
}: {
  id: string;
  model: PublicImageModel | null;
  size: ImageSizeOption;
  resolution: string;
  /** 所选画质决定哪些档位已定价、可以选择 */
  quality: string;
  onSizeChange: (value: ImageSizeOption) => void;
  onResolutionChange: (value: string) => void;
}) {
  const capabilities = model?.capabilities ?? null;
  if (!model || !capabilities || !showsSizeControl(capabilities)) {
    return null;
  }
  const autoAllowed = allowsAuto(model.price);
  const custom = resolution !== "auto" && !isResolutionTier(resolution);
  const options = supportedSizeOptions(capabilities, resolution).filter((option) => option !== "auto" || autoAllowed);
  const showResolution = capabilities.resolutions.length > 1 || capabilities.customSize;
  const [width = "", height = ""] = custom ? resolution.split("x") : [];
  const problem = custom ? customSizeError(resolution, capabilities) : null;
  const tiers = capabilities.resolutions.length > 0 ? pricedTiers(model.price, capabilities, quality) : [];
  const resolutionOptions = [
    ...(autoAllowed ? [{ value: "auto", label: "自动" }] : []),
    ...tiers.map((tier) => ({ value: tier, label: tier, detail: sizeOptionPixels(size, capabilities, tier) ?? tierPixelNotes[tier] })),
    ...(capabilities.customSize ? [{ value: "custom", label: "自定义宽高" }] : []),
  ];

  function changeResolution(next: string): void {
    if (next === "custom") {
      onResolutionChange(resolveModelSize(size, capabilities as PublicModelCapabilities, resolution) ?? "1024x1024");
      return;
    }
    onResolutionChange(next);
    const nextOptions = supportedSizeOptions(capabilities as PublicModelCapabilities, next);
    if (!nextOptions.includes(size)) {
      onSizeChange(nextOptions.find((option) => option !== "auto") ?? "auto");
    }
  }

  return (
    <>
      {!custom ? (
        <div className="field">
          <label htmlFor={`${id}-ratio`}>画面比例</label>
          <SelectMenu
            id={`${id}-ratio`}
            value={size}
            options={options.map((option) => ({ value: option, label: ratioFirst(option), detail: sizeOptionPixels(option, capabilities, resolution) ?? undefined }))}
            onChange={(value) => onSizeChange(value as ImageSizeOption)}
          />
        </div>
      ) : null}
      {showResolution ? (
        <div className={custom ? "field custom-size-field" : "field"}>
          <label htmlFor={`${id}-resolution`}>分辨率</label>
          <SelectMenu id={`${id}-resolution`} value={custom ? "custom" : resolution} options={resolutionOptions} onChange={changeResolution} />
          {custom ? (
            <div className="custom-size-row">
              <input className="input" type="number" aria-label="宽度（像素）" step={capabilities.pixels.multipleOf} value={width} onChange={(event) => onResolutionChange(`${event.target.value}x${height}`)} />
              <span aria-hidden="true">×</span>
              <input className="input" type="number" aria-label="高度（像素）" step={capabilities.pixels.multipleOf} value={height} onChange={(event) => onResolutionChange(`${width}x${event.target.value}`)} />
            </div>
          ) : null}
          {problem ? <span className="field-hint error-text">{problem}</span> : null}
        </div>
      ) : null}
    </>
  );
}

/** 当前输入会发给模型的文字 token；只有按量计费时需要计算 */
export function useTextTokens(model: PublicImageModel | null, text: RequestText): number {
  const { fixedPrompt, hasExtraReferences, mode, negativePrompt, prompt, referenceStrength, styleStrength } = text;
  return useMemo(
    () =>
      model?.price.usage
        ? requestTextTokens({ fixedPrompt, hasExtraReferences, mode, negativePrompt, prompt, referenceStrength, styleStrength }, model.capabilities)
        : 0,
    [fixedPrompt, hasExtraReferences, mode, model, negativePrompt, prompt, referenceStrength, styleStrength],
  );
}

export function useQuote(model: PublicImageModel | null, request: PriceRequest): PriceQuote | null {
  return model && !sizeProblem(model, request.resolution)
    ? quotePrice(model.price, model.capabilities, request, model.usageRates)
    : null;
}

/** “预计最多”的组成，默认收起：生成前只突出一个数字 */
function UsageDetails({ usage, quantity }: { usage: UsageParts; quantity: number }) {
  const { creditUnit } = useAccount();
  const rows = [["图片", usage.image], ["提示词", usage.text], ["参考图", usage.reference]] as const;
  return (
    <details className="price-details">
      <summary>明细</summary>
      <dl>
        {rows.filter(([, value]) => value > 0).map(([label, value]) => (
          <div key={label}><dt>{label}</dt><dd>{(value * quantity).toFixed(1)} {creditUnit}</dd></div>
        ))}
      </dl>
      <small>按上游用量计费，合计不足 1 的部分进 1。“预计最多”是上限：完成后按实际用量结算，用得少会自动退回差额。</small>
    </details>
  );
}

/** 生成按钮旁的价格、剩余额度和余额 */
export function PriceSummary({ quote, quantity }: { quote: PriceQuote | null; quantity: number }) {
  const account = useAccount();
  const { creditShowYuan, creditUnit, user } = account;
  const topUp = topUpLabel(account);
  if (!quote || !user) {
    return null;
  }
  if (quote.error !== null) {
    return <div className="price-summary"><span className="error-text">{quote.error}</span></div>;
  }
  const allowanceLeft = user.monthlyQuota === null ? null : Math.max(0, user.monthlyQuota - user.monthUsed);
  const insufficient = allowanceLeft !== null && allowanceLeft + user.creditBalance < quote.total;
  const parts = quote.usage
    ? []
    : [quantity > 1 ? `${quote.perImage} × ${quantity} 张` : "", quote.surcharge > 0 ? `参考图 ${quote.surcharge}` : ""].filter(Boolean);
  return (
    <div className="price-summary" role="status">
      <span>
        {quote.usage ? "预计最多" : "本次消耗"} <strong>{quote.total}</strong> {creditUnit}
        {creditShowYuan ? `（≈${formatYuan(quote.total)}）` : ""}
        {parts.length > 0 ? <small> = {parts.join(" + ")}</small> : null}
      </span>
      {quote.usage ? <UsageDetails usage={quote.usage} quantity={quantity} /> : null}
      <small>本月额度剩余 {allowanceLeft ?? "不限"} · 余额 {user.creditBalance}</small>
      {insufficient ? (
        <span className="error-text">
          {creditUnit}不足，
          {/* 在新标签页打开：提示词和参考图还没有提交，离开这个页面会丢 */}
          {topUp ? <Link className="topup-link" href="/recharge" target="_blank">去{topUp}</Link> : "请联系管理员充值或调整额度。"}
        </span>
      ) : null}
    </div>
  );
}

/** 按实际像素显示，不裁切；旧图片没有记录实际像素时用请求的尺寸 */
export function imageAspect(image: { width: number; height: number; pixelWidth: number | null; pixelHeight: number | null }): CSSProperties {
  const ratio = (image.pixelWidth || image.width || 1) / (image.pixelHeight || image.height || 1);
  return { aspectRatio: String(ratio), "--ratio": ratio } as CSSProperties;
}

export function imagePixels(image: { pixelWidth: number | null; pixelHeight: number | null }): string | null {
  return image.pixelWidth && image.pixelHeight ? `${image.pixelWidth}×${image.pixelHeight}` : null;
}
