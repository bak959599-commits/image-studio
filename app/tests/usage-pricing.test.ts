import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { awesomeCaseLibrary } from "../lib/awesome-case-library";
import { applyGatewayMetadata, parseGatewayMetadata } from "../lib/gateway-metadata";
import { requestTextTokens } from "../lib/image-request";
import { supportedSizeOptions } from "../lib/model-capabilities";
import type { ResolutionTier } from "../lib/model-capabilities";
import { resolveModelPreset } from "../lib/model-presets";
import { allowsAuto, coerceSelection, creditsPerUsd, markupLabel, normalizePrice, priceNotices, priceRange, quotePrice, settledCredits, supportsUsagePricing, usageCostUsd, usageRange, usageRates } from "../lib/pricing";
import type { PriceRequest } from "../lib/pricing";

const vectors = JSON.parse(readFileSync(new URL("../../gateway/tests/token_vectors.json", import.meta.url), "utf8"));
const settings = { usdCnyRate: 6.8, priceMarkup: 1.8 };

function official(family: string) {
  const metadata = parseGatewayMetadata({
    mode: "image_generation", edit: true, size_mode: "pixels", min_pixels: 655360, max_pixels: 8294400, max_side: 3840, side_multiple: 16,
    max_aspect_ratio: 3, qualities: [...Object.keys(vectors.token_models[family].edge_patches), "auto"],
    pricing: { currency: "USD", input_text_per_mtok: 5, input_image_per_mtok: 8, output_image_per_mtok: 30, token_model: vectors.token_models[family] },
  });
  const preset = resolveModelPreset(family).capabilities;
  return { capabilities: applyGatewayMetadata(preset, preset, metadata), pricing: metadata.pricing! };
}

const flare = official("gpt-image-2.5");
const price = normalizePrice({ usage: true, base: 999, cells: { "medium|1K": 17 }, referenceSurcharge: 10 });
const request: PriceRequest = { size: "ecommerce_main_1_1", resolution: "768x1360", quality: "medium", quantity: 1, referenceCount: 0, textTokens: 247 };
const quote = (overrides: Partial<PriceRequest> = {}, model = flare, rates = usageRates(model.pricing, settings)) =>
  quotePrice(price, model.capabilities, { ...request, ...overrides }, rates);
const total = (...input: Parameters<typeof quote>) => {
  const result = quote(...input);
  return result.error ?? result.total;
};

describe("usage quote", () => {
  test("is the upstream cost plus the markup for the exact size", () => {
    // 256 × $30 + 247 × $5 = $0.008915；× 6.8 × 1.8 × 100 = 10.9
    const result = quote();
    expect(result.error ?? [result.surcharge, result.total, result.tier]).toEqual([0, 11, "1K"]);
    // 明细之和就是未取整的单价
    const { image, reference, text } = (result.error === null && result.usage) || { image: 0, reference: 0, text: 0 };
    expect([image.toFixed(4), text.toFixed(4), reference]).toEqual(["9.4003", "1.5116", 0]);
    expect((image + text).toFixed(4)).toBe((0.008915 * 1224).toFixed(4));
    // 3568 × $30 + 20 × $5 = $0.10714 -> 131.1
    expect(total({ resolution: "2048x2048", quality: "high", textTokens: 20 }, official("gpt-image-2.6"))).toBe(132);
    // 预设比例换算出的尺寸与自定义尺寸一致
    expect(total({ size: "douyin_cover_9_16", resolution: "1K" })).toBe(11);
  });

  test("the owner's real request is quoted at 12 and settles at 11", () => {
    const { prompt } = awesomeCaseLibrary.cases.find((item) => item.id === 376)!;
    const text = { mode: "text_to_image" as const, prompt, negativePrompt: "低清晰度，模糊，变形，多余文字", referenceStrength: 0.6, styleStrength: 0.7 };
    expect(total({ textTokens: requestTextTokens(text, flare.capabilities) })).toBe(12);
    expect(settledCredits(12, 0.008915, creditsPerUsd(settings))).toBe(11);
    expect(markupLabel(11, 0.008915, 6.8)).toBe("+81%");
  });

  test("grows with prompt length, references and quantity, and is rounded once per task", () => {
    expect(total({ textTokens: 10_000 })).toBe(71);
    expect(total({ referenceCount: 2 })).toBe(31);
    // $0.00778 × 1224 = 9.52：四张合计 38.1 进位为 39，而不是 10 × 4 = 40
    expect(total({ textTokens: 20 })).toBe(10);
    expect(total({ textTokens: 20, quantity: 4 })).toBe(39);
    expect(total({ referenceCount: 2, quantity: 4 })).toBe(124);
  });

  test("covers the upstream cost with the full markup for every size and quality", () => {
    for (const family of Object.keys(vectors.token_models)) {
      const model = official(family);
      for (const { height, quality, tokens, width } of vectors.vectors.filter((item: { family: string }) => item.family === family)) {
        const usage = { output_tokens: tokens, input_tokens: 247 };
        const exact = usageCostUsd(usage, model.pricing)! * creditsPerUsd(settings);
        const credits = Number(total({ quality, resolution: `${width}x${height}` }, model));
        expect(credits >= exact - 1e-6 && credits < exact + 1).toBe(true);
      }
    }
  });

  test("needs a concrete quality and size, and complete gateway data", () => {
    expect(allowsAuto(price)).toBe(false);
    expect(String(total({ quality: null }))).toContain("具体画质");
    expect(String(total({ size: "auto", resolution: "auto" }))).toContain("画面比例和分辨率");
    expect(String(total({ quality: "ultra" }))).toContain("该画质暂未开放");
    // 缺少费率时报错，不会退回到保留着的旧价格
    expect(String(total({}, flare, null))).toContain("无法报价");
    expect(usageRates({ ...flare.pricing, tokenModel: undefined }, settings)).toBeNull();
    expect(usageRates({ ...flare.pricing, inputTextPerMtok: null }, settings)).toBeNull();
  });

  test("selections are coerced to something that can be priced", () => {
    expect(coerceSelection(price, flare.capabilities, { size: "auto", resolution: "auto", quality: null })).toEqual({
      size: "ecommerce_main_1_1", resolution: "1K", quality: "medium",
    });
  });
});

describe("the range shown when choosing a model", () => {
  const sunburst = official("gpt-image-2.6");
  const rangeOf = (model: ReturnType<typeof official>, capabilities = model.capabilities) =>
    usageRange(price, capabilities, usageRates(model.pricing, settings))!;

  test("contains the quote of every combination the page offers, and both ends can be selected", () => {
    const text = { mode: "text_to_image" as const, negativePrompt: "低清晰度，模糊，变形，多余文字", referenceStrength: 0.6, styleStrength: 0.7 };
    for (const model of [flare, sunburst]) {
      const { low, high } = rangeOf(model);
      const { capabilities } = model;
      const seen = ["", "樱花树下的咖啡馆，清晨薄雾，电影感光线"].flatMap((prompt) =>
        capabilities.resolutions.flatMap((resolution) =>
          supportedSizeOptions(capabilities, resolution).filter((size) => size !== "auto").flatMap((size) =>
            capabilities.qualities.map((quality) =>
              // 页面会先收敛所选参数再报价
              Number(total({ ...coerceSelection(price, capabilities, { size, resolution, quality }), textTokens: requestTextTokens({ ...text, prompt }, capabilities) }, model)),
            ),
          ),
        ),
      );
      expect(seen.length).toBeGreaterThan(200);
      expect(seen.filter((credits) => !(credits >= low && credits <= high))).toEqual([]);
      expect([Math.min(...seen), Math.max(...seen)]).toEqual([low, high]);
    }
  });

  test("covers only the qualities and resolutions the admin enabled", () => {
    const only = (qualities: string[], resolutions: ResolutionTier[]) => rangeOf(sunburst, { ...sunburst.capabilities, qualities, resolutions });
    // 最便宜的是 2.35:1 的公众号封面，最贵的是 1:1
    expect(only(["low"], ["1K"])).toEqual({ low: 14, high: 31 });
    expect(only(["medium"], ["1K"])).toEqual({ low: 23, high: 54 });
    expect(only(["high"], ["1K"])).toEqual({ low: 28, high: 65 });
    expect(only(["low", "medium"], ["1K"])).toEqual({ low: 14, high: 54 });
    expect(only(["low", "medium"], ["1K", "2K"]).high).toBeGreaterThan(54);
  });

  test("is worded as an estimate, and is absent when the model cannot be quoted", () => {
    expect(priceRange(price, "积分", { low: 14, high: 54 })).toBe("预计 14–54 积分/张");
    expect(priceRange(price, "积分", { low: 7, high: 7 })).toBe("预计 7 积分/张");
    expect(usageRange(price, flare.capabilities, null)).toBeNull();
    expect(usageRange({ ...price, usage: false }, flare.capabilities, usageRates(flare.pricing, settings))).toBeNull();
    // 其他计价方式不受影响
    expect(priceRange({ ...price, usage: false, base: 3, cells: {} })).toBe("3 积分/张");
  });
});

describe("settlement", () => {
  const rate = creditsPerUsd(settings);
  test("charges the actual cost, never more than the quote, and the quote when the cost is unknown", () => {
    expect(settledCredits(12, 0.008915, rate)).toBe(11);
    expect(settledCredits(12, 0.5, rate)).toBe(12);
    expect(settledCredits(12, null, rate)).toBe(12);
    expect(settledCredits(12, 0.000001, rate)).toBe(1);
    // 其他计价方式与上游成本无关
    expect(settledCredits(17, 0.008915, null)).toBe(17);
    expect(settledCredits(0, 0.008915, null)).toBe(0);
  });
});

test("the admin list names the mode and warns when a model cannot be priced", () => {
  expect(priceRange(price)).toBe("按量计费");
  expect(supportsUsagePricing(flare.capabilities, flare.pricing)).toBe(true);
  expect(supportsUsagePricing({ ...flare.capabilities, sizeMode: "ratio" }, flare.pricing)).toBe(false);
  expect(priceNotices(price, flare.capabilities, flare.pricing)).toEqual([]);
  expect(priceNotices(price, flare.capabilities, null)).toEqual(["缺少用量计价数据，用户无法使用"]);
  expect(priceNotices({ ...price, referenceSurcharge: 0 }, flare.capabilities, flare.pricing)).toEqual(["没有填写参考图预估，图生图可能低于成本"]);
});

test("switching modes keeps the old prices", () => {
  const { usage, ...rest } = normalizePrice(JSON.parse(JSON.stringify(price)));
  expect([usage, rest]).toEqual([true, { base: 999, cells: { "medium|1K": 17 }, auto: null, referenceSurcharge: 10 }]);
  expect(total({}, flare)).toBe(11);
  const back = quotePrice({ ...price, usage: false }, flare.capabilities, request);
  expect(back.error ?? [back.total, back.usage]).toEqual([17, null]);
  // 升级前保存的价格没有 usage 字段
  expect(normalizePrice({ base: 3 }).usage).toBe(false);
});
