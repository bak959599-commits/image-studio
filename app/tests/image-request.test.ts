import { describe, expect, test } from "bun:test";
import { buildImageRequestParams, planRequestBatch, staleTaskReason, toFormFields } from "../lib/image-request";
import { normalizeCapabilities, resolveModelSize, supportedSizeOptions } from "../lib/model-capabilities";
import type { ModelCapabilities } from "../lib/model-capabilities";
import { modelPresets, presetCapabilities, resolveModelPreset } from "../lib/model-presets";

const task = {
  mode: "text_to_image" as "text_to_image" | "image_to_image",
  prompt: "一只猫",
  negative_prompt: null,
  size: "banner_16_9",
  resolution: "auto",
  quality: "high" as string | null,
  reference_strength: 0.6,
  style_strength: 0.7,
  reference_image_id: null,
};
const caps = (name: string) => resolveModelPreset(name).capabilities;
/** 与创建任务时一致：尺寸先换算好再保存 */
const saved = (input: typeof task, capabilities: ModelCapabilities) => ({
  ...input,
  requested_size: resolveModelSize(input.size, capabilities, input.resolution),
});
const build = (input: typeof task, model: string, capabilities: ModelCapabilities, quantity: number) =>
  buildImageRequestParams(saved(input, capabilities), model, capabilities, quantity);

describe("buildImageRequestParams", () => {
  test("sends gpt-image parameters only to gpt-image", () => {
    expect(build(task, "gpt-image-1.5", caps("gpt-image-1.5"), 2)).toEqual({
      model: "gpt-image-1.5",
      prompt: "一只猫",
      n: 2,
      size: "1536x1024",
      quality: "high",
    });
    expect(build(task, "flux-1.1-pro", caps("flux-1.1-pro"), 2)).toEqual({
      model: "flux-1.1-pro",
      prompt: "一只猫",
      size: "1376x768",
    });
  });

  test("uses the configured size parameter name and omits it when unsupported", () => {
    expect(build(task, "grok-imagine-image", caps("grok-imagine-image"), 1)).toEqual({
      model: "grok-imagine-image",
      prompt: "一只猫",
      aspect_ratio: "16:9",
    });
    expect("size" in build(task, "grok-2-image", caps("grok-2-image"), 1)).toBe(false);
  });

  test("merges extraParams as defaults that user choices override", () => {
    const capabilities = { ...caps("gpt-image-2"), extraParams: { quality: "low", output_format: "webp", model: "evil" } };
    const params = build(task, "gpt-image-2", capabilities, 1);
    expect(params.output_format).toBe("webp");
    expect(params.quality).toBe("high");
    expect(params.model).toBe("gpt-image-2");
    expect(build({ ...task, quality: null }, "gpt-image-2", capabilities, 1).quality).toBe("low");
  });

  test("adds strength hints only for models that opt in", () => {
    const edit = { ...task, mode: "image_to_image" as const };
    expect(build(edit, "m", caps("gpt-image-2"), 1).prompt).toContain("参考强度：0.60");
    expect(build(edit, "m", caps("flux-kontext-pro"), 1).prompt).toBe("一只猫");
  });
});

describe("staleTaskReason", () => {
  const gpt = caps("gpt-image-2.5-flare");
  const change = (patch: object) => normalizeCapabilities({ ...gpt, ...patch });
  const priced = (input: Partial<typeof task>) => saved({ ...task, ...input }, gpt);

  test("a task is never stale while its model is unchanged", () => {
    for (const { pattern: _pattern, ...preset } of modelPresets) {
      void _pattern;
      const capabilities = presetCapabilities({ ...preset, pattern: /x/ });
      for (const resolution of ["auto", ...capabilities.resolutions]) {
        for (const size of supportedSizeOptions(capabilities, resolution)) {
          const quality = capabilities.qualities[0] ?? null;
          expect(staleTaskReason(saved({ ...task, size, resolution, quality }, capabilities), capabilities)).toBeNull();
        }
      }
    }
  });

  test("a removed tier, quality or custom size makes the task stale", () => {
    expect(staleTaskReason(priced({ resolution: "4K" }), change({ resolutions: ["1K", "2K"] }))).toContain("尺寸 3840x2160");
    expect(staleTaskReason(priced({ quality: "max" }), change({ qualities: ["low", "high"] }))).toContain("画质 max");
    expect(staleTaskReason(priced({ resolution: "1280x1264" }), change({ customSize: false }))).toContain("尺寸 1280x1264");
    expect(staleTaskReason(priced({ quality: null }), change({ sizeMode: "none" }))).toContain("尺寸");
  });

  test("the stored size is sent even if the preset now maps to another one", () => {
    const list = change({ sizeMode: "openai", sizes: ["1536x1024"], resolutions: undefined });
    const wider = change({ sizeMode: "openai", sizes: ["1536x1024", "1344x768"], resolutions: undefined });
    const stored = saved(task, list);
    expect(resolveModelSize(task.size, wider)).toBe("1344x768");
    expect(staleTaskReason(stored, wider)).toBeNull();
    expect(buildImageRequestParams(stored, "m", wider, 1).size).toBe("1536x1024");
    // 创建时没有指定尺寸，之后也不会擅自加上
    expect("size" in buildImageRequestParams({ ...stored, requested_size: null }, "m", wider, 1)).toBe(false);
  });
});

test("serializes multipart fields", () => {
  expect(toFormFields({ a: 1, b: true, c: { d: 1 }, e: null })).toEqual([["a", "1"], ["b", "true"], ["c", '{"d":1}']]);
});

test("splits quantity by maxN and concurrency", () => {
  expect(planRequestBatch(4, 1, 2)).toEqual([1, 1]);
  expect(planRequestBatch(4, 4, 2)).toEqual([4]);
  expect(planRequestBatch(4, 3, 2)).toEqual([3, 1]);
});
