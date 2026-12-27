import { describe, expect, test } from "bun:test";
import { readImageDimensions } from "../lib/image-dimensions";
import {
  coerceResolution,
  coerceSizeOption,
  conservativeCapabilities,
  customSizeError,
  normalizeCapabilities,
  resolveModelSize,
  supportedSizeOptions,
  tierOfSize,
  toPublicCapabilities,
  validateModelRequest,
} from "../lib/model-capabilities";
import { displayNameForModel, findModelPreset, looksLikeImageModel, resolveModelPreset } from "../lib/model-presets";
import { apiSizeForOption, sizeOptions } from "../lib/image-options";
import { parseModelList } from "../lib/channel-models";
import { createImageModelSchema } from "../lib/validation";

const caps = (name: string) => resolveModelPreset(name).capabilities;

describe("model presets", () => {
  test("matches common families, with or without provider prefixes", () => {
    const expected: Record<string, string | null> = {
      "gpt-image-2": "gpt-image-2",
      "openai/gpt-image-2.6-sunburst": "gpt-image-2.5",
      "openai/gpt-image-1-mini": "gpt-image",
      "relay/gpt-image-1.5": "gpt-image",
      "relay/doubao-seedream-4-5-251128": "seedream",
      "gemini/gemini-2.5-flash-image": "gemini-image",
      "nano-banana-pro": "gemini-image",
      "imagen-4.0-generate-001": "imagen",
      "black_forest_labs/flux-kontext-pro": "flux-kontext",
      "flux-2-pro": "flux-2",
      "flux.2-dev": "flux-2",
      "flux-1.1-pro": "flux",
      "fal_ai/fal-ai/flux/schnell": "flux",
      "doubao-seededit-3-0-i2i-250628": "seededit",
      "doubao-seedream-3-0-t2i-250415": "seedream-3",
      "doubao-seedream-4-5-251128": "seedream",
      "qwen-image-edit-plus": "qwen-image-edit",
      "qwen-image-plus": "qwen-image",
      "wan2.5-t2i-preview": "wan-image",
      "wan2.2-t2v-plus": null,
      "grok-2-image": "grok-2-image",
      "grok-imagine-image": "grok-image",
      "grok-imagine-video": null,
      "recraft/recraftv3": "recraft",
      "ideogram-v3": "ideogram",
      "firefly-image-4": "firefly",
      "gpt-5.5": null,
    };
    for (const [name, preset] of Object.entries(expected)) {
      expect([name, findModelPreset(name)?.id ?? null]).toEqual([name, preset]);
    }
  });

  test("unknown models only get prompt and size", () => {
    const resolved = resolveModelPreset("some-vendor/mystery-model");
    expect(resolved.presetId).toBeNull();
    expect(resolved.capabilities).toEqual(conservativeCapabilities);
    expect(resolved.capabilities.imageEdit).toBe(false);
    expect(looksLikeImageModel("gpt-5.5")).toBe(false);
    expect(looksLikeImageModel("acme-image-large")).toBe(true);
    expect(displayNameForModel("fal_ai/fal-ai/flux-pro")).toBe("flux-pro");
  });
});

describe("size mapping", () => {
  test("keeps the original mapping for fixed-size gpt-image models", () => {
    for (const option of sizeOptions) {
      expect([option, resolveModelSize(option, caps("gpt-image-1.5"))]).toEqual([option, apiSizeForOption(option)]);
    }
  });

  test("maps to the closest size of each size mode", () => {
    expect(resolveModelSize("douyin_cover_9_16", caps("gemini-2.5-flash-image"))).toBe("768x1376");
    expect(resolveModelSize("banner_16_9", caps("flux-kontext-pro"))).toBe("16:9");
    expect(resolveModelSize("wechat_cover_235_1", caps("flux-kontext-pro"))).toBe("21:9");
    expect(resolveModelSize("ecommerce_main_1_1", caps("grok-2-image"))).toBeNull();
    expect(resolveModelSize("auto", caps("seedream-4.5"))).toBeNull();
  });

  test("free pixel sizes respect edge limits and multiples", () => {
    for (const name of ["flux-1.1-pro", "flux-2-pro", "seedream-4.5", "seedream-3.0", "wan2.5-t2i"]) {
      const { pixels } = caps(name);
      for (const option of sizeOptions.filter((item) => item !== "auto")) {
        const [width, height] = (resolveModelSize(option, caps(name)) ?? "").split("x").map(Number);
        for (const edge of [width, height]) {
          expect(edge % pixels.multipleOf).toBe(0);
          expect(edge).toBeGreaterThanOrEqual(pixels.minEdge);
          expect(edge).toBeLessThanOrEqual(pixels.maxEdge);
        }
      }
    }
    // Seedream 4.5 要求总像素不低于 2560x1440
    const [width, height] = (resolveModelSize("banner_16_9", caps("seedream-4.5")) ?? "").split("x").map(Number);
    expect(width * height).toBeGreaterThanOrEqual(3_686_400);
  });

  test("only offers sizes with a matching orientation", () => {
    expect(supportedSizeOptions(conservativeCapabilities)).toEqual(["auto", "ecommerce_main_1_1"]);
    expect(coerceSizeOption("banner_16_9", conservativeCapabilities)).toBe("auto");
    expect(supportedSizeOptions(caps("gpt-image-2"))).toEqual([...sizeOptions]);
  });
});

describe("request validation", () => {
  const base = { mode: "text_to_image" as const, size: "auto", quality: null, referenceCount: 0 };

  test("rejects anything outside the declared capabilities", () => {
    expect(validateModelRequest("GPT", caps("gpt-image-2"), { ...base, quality: "high" })).toBeNull();
    expect(validateModelRequest("FLUX", caps("flux-1.1-pro"), { ...base, quality: "high" })).toContain("不支持画质");
    expect(validateModelRequest("FLUX", caps("flux-1.1-pro"), { ...base, mode: "image_to_image", referenceCount: 1 })).toContain("不支持图生图");
    expect(validateModelRequest("Edit", caps("qwen-image-edit"), base)).toContain("只支持图生图");
    expect(validateModelRequest("Banana", caps("nano-banana"), { ...base, mode: "image_to_image", referenceCount: 4 })).toContain("最多支持 3 张");
    expect(validateModelRequest("X", conservativeCapabilities, { ...base, size: "banner_16_9" })).toContain("不支持尺寸");
  });

  test("normalizes stored JSON and hides extraParams from users", () => {
    const normalized = normalizeCapabilities({ imageEdit: true, maxReferenceImages: 99, maxN: 0, sizes: ["bad", "1024x1024"], extraParams: { model: "x", seed: 1 } });
    expect(normalized.maxReferenceImages).toBe(16);
    expect(normalized.maxN).toBe(1);
    expect(normalized.sizes).toEqual(["1024x1024"]);
    expect(normalized.extraParams).toEqual({ seed: 1 });
    expect("extraParams" in toPublicCapabilities(normalized)).toBe(false);
    expect(normalizeCapabilities(null)).toEqual(conservativeCapabilities);
  });

  test("admin schema accepts presets and rejects reserved extra params", () => {
    const model = { apiModel: "flux-2-pro", displayName: "FLUX.2", costPerImage: 0.03, capabilities: caps("flux-2-pro") };
    expect(createImageModelSchema.safeParse(model).success).toBe(true);
    const reserved = { ...model, capabilities: { ...model.capabilities, extraParams: { prompt: "x" } } };
    expect(createImageModelSchema.safeParse(reserved).success).toBe(false);
  });
});

test("parses OpenAI and plain model lists", () => {
  expect(parseModelList({ data: [{ id: "b" }, { id: "a" }, { id: "a" }, { name: "x" }] })).toEqual(["a", "b"]);
  expect(parseModelList({ models: ["m"] })).toEqual(["m"]);
  expect(() => parseModelList({ error: "nope" })).toThrow("格式不正确");
});

describe("resolution tiers", () => {
  const gpt = caps("openai/gpt-image-2.6-sunburst");

  test("classifies the documented OpenAI sizes", () => {
    const tiers = ["1024x1024", "1536x1024", "2048x2048", "2560x1440", "2880x2880", "3840x2160"].map(tierOfSize);
    expect(tiers).toEqual(["1K", "1K", "2K", "2K", "4K", "4K"]);
  });

  test("every ratio in every tier is legal and stays inside its tier", () => {
    expect(gpt.resolutions).toEqual(["1K", "2K", "4K"]);
    for (const tier of gpt.resolutions) {
      for (const option of sizeOptions) {
        const size = resolveModelSize(option, gpt, tier) ?? "";
        expect([option, tier, customSizeError(size, gpt)]).toEqual([option, tier, null]);
        expect([option, size, tierOfSize(size)]).toEqual([option, size, tier]);
      }
    }
    expect(resolveModelSize("banner_16_9", gpt, "4K")).toBe("3840x2160");
    expect(resolveModelSize("auto", gpt, "auto")).toBeNull();
  });

  test("validates custom sizes against the model rules", () => {
    expect(resolveModelSize("auto", gpt, "1536x864")).toBe("1536x864");
    expect(customSizeError("1000x1000", gpt)).toContain("16 的倍数");
    expect(customSizeError("4096x1024", gpt)).toContain("3840");
    expect(customSizeError("512x512", gpt)).toContain("总像素");
    expect(customSizeError("3200x1024", gpt)).toContain("3:1");
    expect(customSizeError("x1024", gpt)).toContain("请填写");
    expect(customSizeError("1024x1024", caps("gpt-image-1.5"))).toContain("不支持自定义");
  });

  test("only offers tiers the size rules can produce", () => {
    expect(caps("gpt-image-1.5").resolutions).toEqual(["1K"]);
    expect(caps("firefly-image-5").resolutions).toEqual(["2K"]);
    expect(caps("seedream-4.5").resolutions).toEqual(["2K", "4K"]);
    expect(caps("grok-2-image").resolutions).toEqual([]);
    const limited = normalizeCapabilities({ ...gpt, resolutions: ["1K", "4K"], customSize: false });
    expect(coerceResolution("2K", limited)).toBe("auto");
    expect(coerceResolution("1536x864", limited)).toBe("auto");
    const request = { mode: "text_to_image" as const, size: "auto", quality: null, referenceCount: 0 };
    expect(validateModelRequest("X", limited, { ...request, resolution: "2K" })).toContain("不支持分辨率");
    expect(validateModelRequest("X", limited, { ...request, resolution: "1536x864" })).toContain("不支持尺寸");
    expect(validateModelRequest("X", caps("gpt-image-2"), { ...request, quality: "xhigh" })).toContain("不支持画质");
  });
});

test("reads real pixel sizes from image headers", () => {
  const png = new Uint8Array(24);
  png.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  new DataView(png.buffer).setUint32(16, 2048);
  new DataView(png.buffer).setUint32(20, 1152);
  expect(readImageDimensions(png)).toEqual({ width: 2048, height: 1152 });
  const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc2, 0, 11, 8, 0x04, 0x00, 0x06, 0x00, 1]);
  expect(readImageDimensions(jpeg)).toEqual({ width: 1536, height: 1024 });
  const webp = new Uint8Array(30);
  webp.set(new TextEncoder().encode("RIFF"), 0);
  webp.set(new TextEncoder().encode("WEBPVP8X"), 8);
  webp.set([0xff, 0x07, 0, 0x7f, 0x04, 0], 24);
  expect(readImageDimensions(webp)).toEqual({ width: 2048, height: 1152 });
  expect(readImageDimensions(new Uint8Array([1, 2, 3]))).toBeNull();
});
