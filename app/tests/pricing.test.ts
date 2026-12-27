import { describe, expect, test } from "bun:test";
import { applyGatewayMetadata, parseGatewayMetadata } from "../lib/gateway-metadata";
import { resolutionTiers, supportedSizeOptions } from "../lib/model-capabilities";
import { modelPresets, resolveModelPreset } from "../lib/model-presets";
import { coerceSelection, normalizePrice, priceAxes, priceCellKey, pricedQualities, pricedTiers, priceNotices, quotePrice, suggestPrice, usageCostUsd, usdToCredits } from "../lib/pricing";
import type { ModelPrice } from "../lib/pricing";

const preset = (name: string) => resolveModelPreset(name).capabilities;
const metadata = parseGatewayMetadata({
  mode: "image_generation", edit: true, size_mode: "pixels", min_pixels: 655360, max_pixels: 8294400, max_side: 3840,
  side_multiple: 16, max_aspect_ratio: 3, qualities: ["low", "medium", "high", "xhigh", "max", "auto"], max_reference_images: 16,
  pricing: {
    currency: "USD", input_text_per_mtok: 5, input_image_per_mtok: 8, output_image_per_mtok: 30,
    per_image: [
      { quality: "medium", size: "1024x1024", usd: 0.0435 }, { quality: "medium", size: "1536x1024", usd: 0.034 },
      { quality: "medium", size: "2048x2048", usd: 0.0883 }, { quality: "medium", size: "2560x1440", usd: 0.0473 },
      { quality: "medium", size: "2880x2880", usd: 0.1468 }, { quality: "medium", size: "3840x2160", usd: 0.0857 },
      { quality: "low", size: "1024x1024", usd: 0.0247 },
    ],
  },
});
const gpt = applyGatewayMetadata(preset("gpt-image-2.6-sunburst"), preset("gpt-image-2.6-sunburst"), metadata);
const settings = { usdCnyRate: 7, priceMarkup: 1 };
const request = { size: "ecommerce_main_1_1", resolution: "1K", quality: "medium" as string | null, quantity: 1, referenceCount: 0, textTokens: 0 };
const total = (price: ModelPrice, overrides = {}) => {
  const quote = quotePrice(price, gpt, { ...request, ...overrides });
  return quote.error ?? quote.total;
};

describe("gateway pricing fields", () => {
  test("drives capabilities", () => {
    expect(gpt.qualities).toEqual(["low", "medium", "high", "xhigh", "max"]);
    expect([gpt.maxReferenceImages, gpt.pixels.maxEdge, gpt.pixels.maxAspectRatio]).toEqual([16, 3840, 3]);
    expect(gpt.customSize).toBe(true);
    expect(parseGatewayMetadata({ pricing: { currency: "EUR", per_image: [] } }).pricing).toBeNull();
  });
});

describe("suggestPrice", () => {
  const price = suggestPrice(gpt, metadata.pricing, 0.04, settings);

  test("uses the most expensive documented size of each tier", () => {
    expect([price.cells["medium|1K"], price.cells["medium|2K"], price.cells["medium|4K"]]).toEqual([31, 62, 103]);
    expect(price.auto).toBeNull();
    expect("high|1K" in price.cells).toBe(false);
  });

  test("falls back to a flat price without gateway pricing", () => {
    expect(suggestPrice(gpt, null, 0.04, { usdCnyRate: 7.2, priceMarkup: 1.2 })).toEqual({
      usage: false, base: 35, cells: {}, auto: null, referenceSurcharge: 0,
    });
  });

  test("a zero cost is unknown, not free", () => {
    expect(suggestPrice(gpt, null, 0, settings).base).toBe(1);
    const { pricing } = parseGatewayMetadata({
      pricing: { per_image: [{ quality: "low", size: "1024x1024", usd: 0 }, { quality: "high", size: "1024x1024", usd: 0 }, { quality: "high", size: "2048x2048", usd: 0.2 }] },
    });
    const suggested = suggestPrice(gpt, pricing, 0.04, settings);
    // low 完全未知，留空；high|1K 由已公布的 2K 价格推算
    expect("low|1K" in suggested.cells).toBe(false);
    expect([suggested.cells["high|1K"], suggested.cells["high|2K"]]).toEqual([35, 140]);
    expect(suggestPrice(gpt, parseGatewayMetadata({ pricing: { per_image: [{ quality: "low", size: "1024x1024", usd: 0 }] } }).pricing, 0.04, settings).cells).toEqual({});
  });
});

describe("quotePrice", () => {
  const matrix = normalizePrice({ base: 200, cells: { "medium|1K": 31, "medium|2K": 62, "low|1K": 2.1 } });

  test("prices by quality and tier, rounding each image up", () => {
    expect(total(matrix)).toBe(31);
    expect(total(matrix, { resolution: "2K", quantity: 2 })).toBe(124);
    expect(total(matrix, { quality: "low", quantity: 4 })).toBe(12);
    expect(total(matrix, { resolution: "2560x1440" })).toBe(62);
  });

  test("an unpriced combination cannot be ordered, including through a custom size", () => {
    for (const overrides of [{ resolution: "4K" }, { quality: "high" }, { quality: "low", resolution: "2K" }, { resolution: "2880x2880" }]) {
      expect(String(total(matrix, overrides))).toContain("暂未开放");
    }
    expect(pricedQualities(matrix, gpt)).toEqual(["low", "medium"]);
    expect([pricedTiers(matrix, gpt, "low"), pricedTiers(matrix, gpt, "medium")]).toEqual([["1K"], ["1K", "2K"]]);
  });

  test("an explicit zero is honoured and pointed out to the admin", () => {
    expect(total(normalizePrice({ base: 0 }))).toBe(0);
    expect(priceNotices(normalizePrice({ base: 0 }), gpt)).toEqual(["免费"]);
    expect(priceNotices(normalizePrice({ base: 3 }), gpt)).toEqual([]);
    expect(priceNotices(normalizePrice({ base: 0, cells: { "medium|1K": 0, "medium|2K": 5 } }), gpt)).toEqual(["1 个组合免费", "13 个组合未定价，不可选择"]);
  });

  test("a model without selectable tiers uses its single price column whatever size is sent", () => {
    const ratio = applyGatewayMetadata(preset("seedream-4.5"), preset("seedream-4.5"), parseGatewayMetadata({ size_mode: "ratio" }));
    expect(ratio.resolutions).toEqual([]);
    const { tiers } = priceAxes(ratio);
    const price = normalizePrice({ base: 1, cells: { [priceCellKey("", tiers[0])]: 7 } });
    const quote = quotePrice(price, ratio, { ...request, resolution: "auto", quality: null });
    expect(quote.error ?? quote.total).toBe(7);
  });

  test("auto quality or size needs its own price", () => {
    expect(String(total(matrix, { quality: null }))).toContain("具体画质");
    expect(String(total(matrix, { size: "auto", resolution: "auto" }))).toContain("比例和分辨率");
    expect(total({ ...matrix, auto: 90 }, { quality: null, quantity: 2 })).toBe(180);
  });

  test("flat prices ignore quality and size; references are charged once per task", () => {
    const flat = normalizePrice({ base: 3, referenceSurcharge: 1.5 });
    expect(total(flat, { quality: null, size: "auto", resolution: "auto" })).toBe(3);
    expect(total(flat, { quantity: 4, referenceCount: 3 })).toBe(17);
  });

  test("does not overcharge because of floating point", () => {
    expect(usdToCredits(0.03, 1, 1)).toBe(3);
    expect(usdToCredits(0.0301, 1, 1)).toBe(4);
  });
});

test("selection defaults to medium, 1K and a square when auto is not allowed", () => {
  const matrix = normalizePrice({ base: 1, cells: { "medium|1K": 1 } });
  const auto = { size: "auto", resolution: "auto", quality: null };
  expect(coerceSelection(matrix, gpt, auto)).toEqual({ size: "ecommerce_main_1_1", resolution: "1K", quality: "medium" });
  expect(coerceSelection({ ...matrix, auto: 9 }, gpt, auto)).toEqual({ size: "auto", resolution: "auto", quality: "" });
  const wide = { size: "banner_16_9", resolution: "4K", quality: "max" };
  expect(coerceSelection(normalizePrice({ base: 1, cells: { "medium|1K": 1, "max|4K": 9 } }), gpt, wide)).toEqual(wide);
  // 没有定价的画质和档位换成已定价的
  expect(coerceSelection(matrix, gpt, wide)).toEqual({ size: "banner_16_9", resolution: "1K", quality: "medium" });
  const listModel = preset("firefly-image-5");
  expect(coerceSelection(matrix, listModel, auto).size).toBe("ecommerce_main_1_1");
});

test("the coerced selection can always be priced as long as one combination is", () => {
  const capabilitySets = [gpt, ...modelPresets.map((item) => preset(item.id))];
  let checked = 0;
  for (const capabilities of capabilitySets) {
    const { qualities, tiers } = priceAxes(capabilities);
    for (const quality of qualities) {
      for (const tier of tiers) {
        for (const auto of [null, 50]) {
          const price = normalizePrice({ base: 1, cells: { [priceCellKey(quality, tier)]: 5 }, auto });
          for (const resolution of ["auto", ...resolutionTiers]) {
            for (const size of supportedSizeOptions(capabilities)) {
              for (const wanted of [null, "medium", "max"]) {
                const selection = coerceSelection(price, capabilities, { size, resolution, quality: wanted });
                const quote = quotePrice(price, capabilities, { ...selection, quality: selection.quality || null, quantity: 1, referenceCount: 0, textTokens: 0 });
                expect(quote.error).toBeNull();
                expect(coerceSelection(price, capabilities, selection)).toEqual(selection);
                checked += 1;
              }
            }
          }
        }
      }
    }
  }
  expect(checked).toBeGreaterThan(1000);
});

test("computes cost from token usage only when it is complete", () => {
  const usage = { output_tokens: 1000, input_tokens_details: { text_tokens: 100, image_tokens: 500 } };
  expect(Math.round((usageCostUsd(usage, metadata.pricing!) ?? 0) * 1e6)).toBe(34_500);
  expect(usageCostUsd(null, metadata.pricing!)).toBeNull();
});
