import { readFileSync } from "node:fs";
import { describe, expect, test } from "bun:test";
import { awesomeCaseLibrary } from "../lib/awesome-case-library";
import { requestTextTokens } from "../lib/image-request";
import { estimateTextTokens, outputTokens, parseTokenModel } from "../lib/token-model";

const readJson = (file: string) => JSON.parse(readFileSync(new URL(file, import.meta.url), "utf8"));

interface Vector { source: string; family: string; quality: string; width: number; height: number; tokens: number }
// 与网关共用的测试数据：官方表格、真实账单，以及覆盖取整规则的尺寸
const shared = readJson("../../gateway/tests/token_vectors.json") as { token_models: Record<string, unknown>; vectors: Vector[] };
const models = Object.fromEntries(Object.entries(shared.token_models).map(([family, value]) => [family, parseTokenModel(value)!]));

describe("output tokens", () => {
  test("match the vectors shared with the gateway", () => {
    expect(new Set(shared.vectors.map((item) => item.source)).size).toBe(3);
    const wrong = shared.vectors.filter(({ family, height, quality, tokens, width }) => outputTokens(models[family], quality, width, height) !== tokens);
    expect(wrong).toEqual([]);
  });

  test("match the owner's billed requests", () => {
    expect(outputTokens(models["gpt-image-2.5"], "medium", 768, 1360)).toBe(256);
    expect(outputTokens(models["gpt-image-2.5"], "high", 1024, 1536)).toBe(1372);
  });

  test("unknown qualities, algorithms and incomplete parameters are refused", () => {
    expect(outputTokens(models["gpt-image-2"], "max", 1024, 1024)).toBeNull();
    expect(outputTokens(models["gpt-image-2"], "constructor", 1024, 1024)).toBeNull();
    const valid = shared.token_models["gpt-image-2.6"] as Record<string, unknown>;
    for (const broken of [{ kind: "gpt_image_patches_v2" }, { edge_patches: {} }, { edge_patches: { low: "16" } }, { pixel_divisor: 0 }, { pixel_offset: undefined }, { scale: { low: -1 } }]) {
      expect(parseTokenModel({ ...valid, ...broken })).toBeNull();
    }
    expect(parseTokenModel(null)).toBeNull();
  });
});

describe("prompt tokens", () => {
  const fixture = readJson("./fixtures/prompt-tokens.json") as { negativePrompt: string; cases: Record<string, number>; samples: Array<[string, number, string]> };
  const base = { mode: "text_to_image" as const, negativePrompt: fixture.negativePrompt, referenceStrength: 0.6, styleStrength: 0.7 };
  const hints = { promptHints: true };
  const overhead = 6; // 真实账单比分词结果多出的 token

  test("never fall below the real count, and stay close to it", () => {
    let ratio = 0;
    for (const { id, prompt } of awesomeCaseLibrary.cases) {
      const real = fixture.cases[String(id)] + overhead;
      const estimate = requestTextTokens({ ...base, prompt }, hints);
      expect(estimate >= real).toBe(true);
      ratio += estimate / real / awesomeCaseLibrary.cases.length;
    }
    expect(ratio).toBeLessThan(1.45);
  });

  test("hold for short, long, mixed, upper-case, code and other scripts", () => {
    expect(new Set(fixture.samples.map(([, , group]) => group)).size).toBeGreaterThan(8);
    expect(Math.max(...fixture.samples.map(([text]) => text.length))).toBeGreaterThan(9_500);
    const low = fixture.samples.filter(([text, real]) => estimateTextTokens(text) < real + overhead).map(([text, , group]) => [group, text.slice(0, 40)]);
    expect(low).toEqual([]);
  });

  test("cover everything that is sent, not only what the user typed", () => {
    const tokens = (extra: object) => requestTextTokens({ ...base, negativePrompt: null, prompt: "换成蓝色", ...extra }, hints);
    const plain = tokens({});
    for (const extra of [{ negativePrompt: "模糊" }, { fixedPrompt: "统一处理成白底主图" }, { mode: "image_to_image" }]) {
      expect(tokens(extra)).toBeGreaterThan(plain);
    }
    expect(tokens({ mode: "image_to_image", hasExtraReferences: true })).toBeGreaterThan(tokens({ mode: "image_to_image" }));
  });
});
