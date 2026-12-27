import { describe, expect, test } from "bun:test";
import { findGenerationProblem, maxPromptLength, problemField } from "../lib/generation-check";
import type { GenerationDraft } from "../lib/generation-check";
import { toPublicCapabilities, validateModelRequest } from "../lib/model-capabilities";
import { resolveModelPreset } from "../lib/model-presets";
import { normalizePrice, quotePrice } from "../lib/pricing";
import type { ModelPrice } from "../lib/pricing";
import type { PublicImageModel } from "../lib/types";

function model(name: string, price: ModelPrice = normalizePrice({ base: 3 })): PublicImageModel {
  return {
    id: name, label: name, source: "", displayName: name, vendor: "", description: "", isDefault: true, price, usageRates: null,
    capabilities: toPublicCapabilities(resolveModelPreset(name).capabilities),
  };
}

const gpt = model("gpt-image-2.5-flare");
const draft: GenerationDraft = {
  model: gpt, modelsLoaded: true, mode: "text_to_image", prompt: "一只猫", referenceCount: 0, missingReference: "请上传参考图",
  resolution: "auto", quote: null,
};
const field = (input: Partial<GenerationDraft>) => findGenerationProblem({ ...draft, ...input })?.field ?? null;
const variable = { key: "产品名称", label: "产品名称", type: "text" as const, required: true, placeholder: null, defaultValue: null, helperText: null, options: [] };

describe("findGenerationProblem", () => {
  test("accepts a plain text prompt and an edit with a reference", () => {
    expect(findGenerationProblem(draft)).toBeNull();
    expect(field({ mode: "image_to_image", referenceCount: 1 })).toBeNull();
  });

  test("names the field that stops the request", () => {
    expect(field({ model: null, modelsLoaded: false })).toBe("model");
    expect(field({ model: model("flux-1.1-pro"), mode: "image_to_image", referenceCount: 1 })).toBe("model");
    expect(field({ missingVariables: [variable] })).toBe("variable:产品名称");
    expect(field({ prompt: "  " })).toBe("prompt");
    expect(field({ prompt: "  ", promptOptional: true })).toBeNull();
    expect(field({ prompt: "x".repeat(maxPromptLength + 1) })).toBe("prompt");
    expect(findGenerationProblem({ ...draft, mode: "image_to_image" })).toEqual({ field: "reference", message: "请上传参考图" });
    expect(field({ model: model("nano-banana"), mode: "image_to_image", referenceCount: 4 })).toBe("reference");
    expect(field({ resolution: "1000x1000" })).toBe("size");
    expect(field({ resolution: "1024x" })).toBe("size");
    expect(field({ resolution: "2K" })).toBeNull();
  });

  test("points at quality or size when the combination has no price", () => {
    const priced = model("gpt-image-2.5-flare", normalizePrice({ base: 1, cells: { "medium|1K": 5 } }));
    const quote = (quality: string | null, resolution: string) =>
      quotePrice(priced.price, priced.capabilities, { size: "ecommerce_main_1_1", resolution, quality, quantity: 1, referenceCount: 0, textTokens: 0 });
    expect(field({ model: priced, quote: quote("medium", "1K") })).toBeNull();
    expect(field({ model: priced, quote: quote(null, "1K") })).toBe("quality");
    expect(field({ model: priced, quote: quote("medium", "4K") })).toBe("size");
  });
});

test("maps the server's own error messages to fields", () => {
  const request = { mode: "text_to_image" as const, size: "auto", resolution: "auto", quality: null, referenceCount: 0 };
  // 模型名里含有其他字段的关键词也不能误判
  const message = (name: string, input: object) => validateModelRequest("参考图画质 prompt", model(name).capabilities, { ...request, ...input }) ?? "";
  expect(problemField(message("gpt-image-2", { quality: "ultra" }), 400)).toBe("quality");
  expect(problemField(message("gpt-image-1.5", { size: "douyin_cover_9_16", resolution: "4K" }), 400)).toBe("size");
  expect(problemField(message("gpt-image-2", { resolution: "17x17" }), 400)).toBe("size");
  expect(problemField(message("flux-1.1-pro", { mode: "image_to_image", referenceCount: 1 }), 400)).toBe("model");
  expect(problemField(message("seededit", {}), 400)).toBe("reference");
  expect(problemField(message("nano-banana", { mode: "image_to_image", referenceCount: 4 }), 400)).toBe("reference");
  expect(problemField("图生图需要上传或选择参考图", 400)).toBe("reference");
  expect(problemField("prompt 不能为空", 400)).toBe("prompt");
  expect(problemField("积分不足：本次需要 120，本月额度剩余 0，余额 0。", 402)).toBe("price");
  expect(problemField("价格已更新：本次需要 9，请刷新页面确认后再提交", 409)).toBe("price");
  expect(problemField("所选模型不存在或已停用，请重新选择模型", 400)).toBe("model");
  expect(problemField("请求失败：500", 500)).toBeNull();
});
