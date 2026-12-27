import { describe, expect, test } from "bun:test";
import { applyGatewayMetadata, parseGatewayMetadata, parseModelInfo } from "../lib/gateway-metadata";
import { sizeOptions } from "../lib/image-options";
import { resolveModelSize, showsSizeControl, sizeOptionPixels, supportedSizeOptions } from "../lib/model-capabilities";
import { resolveModelPreset } from "../lib/model-presets";

function capabilities(name: string, info: Record<string, unknown>) {
  const preset = resolveModelPreset(name, true).capabilities;
  return applyGatewayMetadata(preset, preset, parseGatewayMetadata({ mode: "image_generation", ...info }));
}

const shapes = sizeOptions.filter((option) => option !== "auto");
const area = (size: string | null) => (size ?? "0x0").split("x").map(Number).reduce((left, right) => left * right);

describe("parseModelInfo", () => {
  test("reads the LiteLLM shape, skipping wildcards and duplicate deployments", () => {
    const models = parseModelInfo({
      data: [
        { model_name: "openai/*", model_info: {} },
        { model_name: "b/x", model_info: { mode: "image_generation", min_pixels: "921600", size_mode: "weird" } },
        { model_name: "b/x", model_info: { mode: "chat" } },
        { model_name: "a/y" },
      ],
    });
    expect(models?.map((model) => model.name)).toEqual(["a/y", "b/x"]);
    expect(models?.[1].metadata.minPixels).toBe(921_600);
    expect(models?.[1].metadata.sizeMode).toBeNull();
    expect(models?.[1].metadata.edit).toBeNull();
  });

  test("rejects other shapes so the caller falls back to /v1/models", () => {
    for (const payload of [null, "x", { data: [] }, { data: [{ id: "gpt-image-1" }] }, { error: "no" }]) {
      expect(parseModelInfo(payload)).toBeNull();
    }
  });
});

describe("size rules", () => {
  test("pixel limits hold for every shape and keep the shape", () => {
    const cases = [
      capabilities("mai/mai-image-2", { size_mode: "pixels", max_pixels: 1_056_768 }),
      capabilities("volcengine/seedream-5.5", { size_mode: "pixels", min_pixels: 921_600 }),
      capabilities("volcengine/seedream-4.5", { size_mode: "pixels", min_pixels: 3_686_400 }),
      capabilities("x/tight", { size_mode: "pixels", min_pixels: 1_000_000, max_pixels: 1_056_768 }),
      capabilities("x/tiny", { size_mode: "pixels", max_pixels: 300_000 }),
      capabilities("x/huge", { size_mode: "pixels", min_pixels: 8_000_000 }),
    ];
    const ratios: Record<string, number> = { ecommerce_main_1_1: 1, douyin_cover_9_16: 9 / 16, wechat_cover_235_1: 2.35, ecommerce_long_1_2: 0.5 };
    for (const caps of cases) {
      for (const option of shapes) {
        const size = resolveModelSize(option, caps);
        expect(area(size)).toBeGreaterThanOrEqual(caps.pixels.minPixels);
        if (caps.pixels.maxPixels > 0) {
          expect(area(size)).toBeLessThanOrEqual(caps.pixels.maxPixels);
        }
        const [width, height] = (size ?? "").split("x").map(Number);
        expect([width % caps.pixels.multipleOf, height % caps.pixels.multipleOf]).toEqual([0, 0]);
        if (ratios[option]) {
          expect(Math.abs(width / height / ratios[option] - 1)).toBeLessThan(0.05);
        }
      }
    }
  });

  test("list only ever sends listed values", () => {
    const sizes = ["2048x2048", "2688x1536"];
    const caps = capabilities("firefly/image5", { size_mode: "list", sizes });
    expect(supportedSizeOptions(caps)).toEqual(["auto", "ecommerce_main_1_1", "ecommerce_horizontal_4_3", "wechat_cover_235_1", "banner_16_9"]);
    for (const option of supportedSizeOptions(caps)) {
      expect([null, ...sizes].includes(resolveModelSize(option, caps))).toBe(true);
    }
    expect(capabilities("x/y", { size_mode: "list", sizes: ["2K", "auto"] }).sizeMode).toBe("none");
  });

  test("ignored hides the control and sends nothing", () => {
    const caps = capabilities("bfl/flux-3.1-image", { size_mode: "ignored" });
    expect(showsSizeControl(caps)).toBe(false);
    for (const option of shapes) {
      expect(resolveModelSize(option, caps)).toBeNull();
    }
  });

  test("ratio sends WxH as size without promising exact pixels", () => {
    const caps = capabilities("xai/grok-imagine-image-2.0", { size_mode: "ratio" });
    expect([caps.sizeMode, caps.sizeParam]).toEqual(["ratio", "size"]);
    expect(resolveModelSize("ecommerce_main_1_1", caps)).toBe("1024x1024");
    expect(sizeOptionPixels("ecommerce_main_1_1", caps)).toBeNull();
    expect(sizeOptionPixels("ecommerce_main_1_1", { ...caps, sizeMode: "pixels" })).toBe("1024×1024");
  });

  test("upstream or missing rules keep the name preset", () => {
    const preset = resolveModelPreset("relay1/flux-kontext-pro").capabilities;
    expect(capabilities("relay1/flux-kontext-pro", { size_mode: "upstream" })).toEqual(preset);
    expect(capabilities("relay1/flux-kontext-pro", {})).toEqual(preset);
  });
});

describe("capability merge", () => {
  test("edit comes from the gateway, the rest from the preset", () => {
    const gpt = capabilities("openai/gpt-image-2.6-sunburst", { edit: true, size_mode: "pixels" });
    expect([gpt.imageEdit, gpt.maxReferenceImages, gpt.maxN]).toEqual([true, 16, 4]);
    expect(gpt.qualities).toEqual(["low", "medium", "high", "xhigh", "max"]);
    const noEdit = capabilities("google/nano-banana-3", { edit: false });
    expect([noEdit.imageEdit, noEdit.maxReferenceImages]).toEqual([false, 0]);
    const unknown = capabilities("firefly/image5", { edit: true });
    expect([unknown.imageEdit, unknown.maxReferenceImages]).toEqual([true, 1]);
    const editOnly = capabilities("dashscope/qwen-image-edit", { edit: false });
    expect(editOnly.textToImage).toBe(true);
  });
});
