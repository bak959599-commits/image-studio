import { expect, test } from "bun:test";
import { awesomeCaseLibrary } from "../lib/awesome-case-library";
import { caseEntry, mentionsReferenceImage, parseCasePrefill, sizeFromPrompt } from "../lib/case-prefill";
import type { CasePrefill } from "../lib/case-prefill";
import { templateInspirations } from "../lib/template-inspirations";
import { createGenerationTaskSchema } from "../lib/validation";

test("detects the aspect ratio stated in a prompt", () => {
  expect(sizeFromPrompt("luxury poster --ar 9:16 --style raw")).toBe("douyin_cover_9_16");
  expect(sizeFromPrompt('{"aspect_ratio": "2:3 竖版"}')).toBe("poster_2_3");
  expect(sizeFromPrompt("16:9 aspect ratio, cinematic")).toBe("banner_16_9");
  expect(sizeFromPrompt("a clock showing 10:45, score 3:1")).toBeNull();
});

test("detects prompts that need the user's own image", () => {
  expect(mentionsReferenceImage("Transform the provided reference image into a scrapbook")).toBe(true);
  expect(mentionsReferenceImage("基于用户上传自拍生成海报")).toBe(true);
  expect(mentionsReferenceImage("一张白色背景的产品海报")).toBe(false);
});

test("ignores malformed handoff data", () => {
  expect(parseCasePrefill(null)).toBeNull();
  expect(parseCasePrefill("{bad")).toBeNull();
  expect(parseCasePrefill('{"prompt":" "}')).toBeNull();
  expect(parseCasePrefill('{"prompt":"p","size":"nope"}')?.size).toBe("auto");
});

const prefill = (input: Partial<CasePrefill> & { prompt: string }): CasePrefill => ({
  title: "案例", size: "auto", suggestsReference: mentionsReferenceImage(input.prompt), negativePrompt: null, referenceStrength: null,
  styleStrength: null, templateVariables: [], ...input,
});
/** 打开案例后什么都不改，直接点击生成时提交的内容 */
const submittable = (input: CasePrefill) => {
  const { mode, prompt } = caseEntry(parseCasePrefill(JSON.stringify(input))!);
  return createGenerationTaskSchema.safeParse({ mode, prompt, size: input.size });
};

test("a case that came with a reference image starts as text-to-image with a hint", () => {
  const sakura = awesomeCaseLibrary.cases.find((item) => item.id === 377)!;
  const entry = caseEntry(prefill({ title: sakura.title, prompt: sakura.prompt }));
  expect([entry.mode, entry.referenceHint, entry.prompt]).toEqual(["text_to_image", true, sakura.prompt]);
  expect(caseEntry(prefill({ prompt: "一张白色背景的产品海报" })).referenceHint).toBe(false);
});

test("every case can be generated without changing anything", () => {
  const rejected = awesomeCaseLibrary.cases.filter((item) => !submittable(prefill({ prompt: item.prompt })).success);
  expect(rejected.map((item) => item.id)).toEqual([]);
});

test("inspirations fill their required variables with examples", () => {
  for (const { draft } of templateInspirations) {
    const input = prefill({ prompt: draft.defaultPrompt, templateVariables: draft.templateVariables });
    const { prompt, variableValues } = caseEntry(input);
    const missing = draft.templateVariables.filter((variable) => variable.required && !variableValues[variable.key]);
    expect(missing.map((variable) => variable.key)).toEqual([]);
    expect(/[{}]|例如/.test(prompt)).toBe(false);
    expect(submittable(input).success).toBe(true);
  }
  const variable = { key: "类型", label: "类型", type: "text" as const, required: true, placeholder: "例如：服装带货、美妆试色", defaultValue: null, helperText: null, options: [] };
  const optional = { ...variable, key: "场景", label: "场景", required: false };
  expect(caseEntry(prefill({ prompt: "直播：{类型}。场景：{场景}。", templateVariables: [variable, optional] })).prompt).toBe("直播：服装带货。");
});
