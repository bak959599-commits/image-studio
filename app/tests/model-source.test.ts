import { describe, expect, test } from "bun:test";
import { modelLabel, modelSource } from "../lib/model-source";
import { bulkUpdateImageModelsSchema } from "../lib/validation";

const channels = [{ id: "legacy_sub2api", name: "Codex" }, { id: "builtin_env", name: "OpenAI官方Key" }];
const bind = (...ids: string[]) => ids.map((channelId) => ({ channelId, upstreamModel: null }));
const model = (overrides = {}) => ({
  id: "a", apiModel: "gpt-image-2", displayName: "gpt-image-2", vendor: "OpenAI", sourceLabel: null as string | null, channels: bind(), ...overrides,
});

describe("modelSource", () => {
  test("prefers the override, then the single bound channel, then the vendor", () => {
    expect(modelSource(model({ sourceLabel: "手动", channels: bind("builtin_env") }), channels)).toBe("手动");
    expect(modelSource(model({ channels: bind("legacy_sub2api") }), channels)).toBe("Codex");
    expect(modelSource(model({ channels: bind("legacy_sub2api", "builtin_env") }), channels)).toBe("OpenAI");
    expect(modelSource(model(), channels)).toBe("OpenAI");
    expect(modelSource(model({ channels: bind("removed") }), channels)).toBe("OpenAI");
    expect(modelSource(model({ vendor: "" }), channels)).toBe("");
  });

  test("follows a renamed channel", () => {
    const renamed = [{ id: "legacy_sub2api", name: "新名字" }];
    expect(modelSource(model({ channels: bind("legacy_sub2api") }), renamed)).toBe("新名字");
  });
});

describe("modelLabel", () => {
  test("tells same-named models from two channels apart", () => {
    const codex = model({ channels: bind("legacy_sub2api") });
    const official = model({ id: "b", apiModel: "openai/gpt-image-2", channels: bind("builtin_env") });
    const all = [codex, official];
    expect(all.map((item) => modelLabel(item, all, channels))).toEqual(["gpt-image-2 · Codex", "gpt-image-2 · OpenAI官方Key"]);
    expect(modelLabel(model({ vendor: "" }), [], channels)).toBe("gpt-image-2");
  });

  test("adds the vendor, or the API name, when one channel serves twins", () => {
    const bfl = model({ apiModel: "bfl/flux", displayName: "flux", vendor: "BFL", channels: bind("builtin_env") });
    const fal = model({ id: "b", apiModel: "fal/flux", displayName: "flux", vendor: "fal.ai", channels: bind("builtin_env") });
    expect([bfl, fal].map((item) => modelLabel(item, [bfl, fal], channels))).toEqual([
      "flux · OpenAI官方Key（BFL）", "flux · OpenAI官方Key（fal.ai）",
    ]);
    const twin = { ...fal, vendor: "BFL" };
    expect(modelLabel(twin, [bfl, twin], channels)).toBe("flux · OpenAI官方Key（fal/flux）");
  });
});

test("bulk changes keep only submitted fields, and null resets the label", () => {
  const parse = (changes: unknown) => bulkUpdateImageModelsSchema.safeParse({ ids: ["a"], changes });
  expect(parse({ sourceLabel: null }).data?.changes).toEqual({ sourceLabel: null });
  expect(parse({ enabled: false, description: undefined }).data?.changes).toEqual({ enabled: false });
  expect(parse({}).success).toBe(false);
  expect(parse({ costPerImage: -1 }).success).toBe(false);
  expect(parse({ apiModel: "x" }).success).toBe(false);
});
