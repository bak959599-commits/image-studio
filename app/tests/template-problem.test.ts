import { describe, expect, test } from "bun:test";
import { findTemplateProblem } from "../components/templates/template-problem";
import type { TemplateVariableDefinition } from "../lib/types";
import { createTemplateSchema, updateTemplateSchema } from "../lib/validation";

const variable = (change: Partial<TemplateVariableDefinition> = {}): TemplateVariableDefinition => ({ key: "产品名称", label: "产品名称", type: "text", required: false, placeholder: null, defaultValue: null, helperText: null, options: [], ...change });
const form = { name: "商品主图", defaultPrompt: "一张海报", templateVariables: [variable()] };
const problemOf = (change: Partial<typeof form>) => findTemplateProblem({ ...form, ...change });

describe("saving a template", () => {
  test("names the first thing to fix, from top to bottom", () => {
    expect(problemOf({})).toBeNull();
    expect(problemOf({ name: "  ", defaultPrompt: "" })).toEqual({ field: "templateName", message: "请填写模板名称" });
    expect(problemOf({ defaultPrompt: " \n" })).toEqual({ field: "templatePrompt", message: "请填写默认 prompt" });
    expect(problemOf({ name: "长".repeat(81) })?.message).toBe("模板名称最多 80 个字，现在有 81 个");
    expect(problemOf({ templateVariables: [variable(), variable({ key: " " })] })).toEqual({ field: "templateVariableKey-1", message: "变量 2 没有填占位符 key。不需要这个变量的话，请删掉它" });
    expect(problemOf({ templateVariables: [variable({ label: "长".repeat(41) })] })?.field).toBe("templateVariableLabel-0");
    expect(problemOf({ templateVariables: Array.from({ length: 13 }, () => variable()) })?.message).toContain("最多 12 个变量");
    expect(problemOf({ templateVariables: [variable({ label: "" })] })).toBeNull(); // 没有写表单名称时用 key
  });

  test("options that are too long or too many are found, also after the type was changed", () => {
    const withOptions = (options: TemplateVariableDefinition["options"], type: TemplateVariableDefinition["type"] = "select") => problemOf({ templateVariables: [variable(), variable({ type, options })] });
    const fine = { label: "白底", value: "白底" };
    expect(withOptions([fine, { label: "长".repeat(40), value: "长".repeat(120) }])).toBeNull();
    expect(withOptions([fine, { label: "长".repeat(41), value: "长" }])).toEqual({ field: "templateVariableOptions-1", message: "第 2 个选项的文字最多 40 个字，现在有 41 个。内容较长时，可以写成“短的文字=完整内容”" });
    expect(withOptions([{ label: "短", value: "长".repeat(121) }])?.message).toBe("第 1 个选项等号后面的内容最多 120 个字，现在有 121 个");
    expect(withOptions(Array.from({ length: 13 }, () => fine))?.message).toBe("下拉选项最多 12 个，现在有 13 个");
    const hidden = withOptions([{ label: "长".repeat(41), value: "长" }], "text");
    expect(hidden?.field).toBe("templateVariableType-1");
    expect(hidden?.message).toContain("请先换回“下拉选项”再改");
  });

  test("the limits are the ones the server checks", () => {
    const accepted = (change: Partial<typeof form>): boolean => createTemplateSchema.safeParse({ ...form, ...change }).success;
    for (const change of [{}, { name: "长".repeat(80) }, { name: "长".repeat(81) }, { name: " " }, { defaultPrompt: " " }, { defaultPrompt: "长".repeat(20_000) }, { templateVariables: [variable({ key: "长".repeat(41) })] }, { templateVariables: Array.from({ length: 13 }, () => variable()) },
      ...[[40, 120, 1], [41, 1, 1], [1, 121, 1], [1, 1, 12], [1, 1, 13]].map(([label, value, count]) => ({ templateVariables: [variable({ type: "select", options: Array.from({ length: count }, () => ({ label: "长".repeat(label), value: "长".repeat(value) })) })] }))]) {
      expect(accepted(change)).toBe(problemOf(change) === null);
    }
  });

  test("the server explains every limit of a variable in Chinese", () => {
    const option = { label: "白底", value: "白底" };
    const broken: object[] = [
      { key: " " }, { key: undefined }, { key: "长".repeat(41) }, { label: "" }, { label: "长".repeat(41) }, { type: "date" }, { required: "yes" }, { options: "白底" }, { options: Array.from({ length: 13 }, () => option) },
      ...[{ label: "" }, { label: "长".repeat(41) }, { value: "" }, { value: "长".repeat(121) }, { value: undefined }].map((change) => ({ options: [{ ...option, ...change }] })),
    ];
    const bodies = [...broken.map((change) => [{ ...variable(), ...change }]), Array.from({ length: 13 }, () => variable()), "不是列表"];
    for (const schema of [createTemplateSchema, updateTemplateSchema]) {
      for (const templateVariables of bodies) {
        const issues = schema.safeParse({ ...form, templateVariables }).error?.issues ?? [];
        expect(issues.length).toBeGreaterThan(0);
        for (const { message } of issues) {
          expect(message.replace(/[\u4e00-\u9fff，。“”]|\d+|key|true|false|\s/g, "")).toBe(""); // 没有英文原文
        }
      }
    }
  });

  test("the server explains an empty or long name the same way for a new template and an existing one", () => {
    for (const schema of [createTemplateSchema, updateTemplateSchema]) {
      const messages = (body: object): string[] => schema.safeParse({ ...form, ...body }).error?.issues.map(({ message }) => message) ?? [];
      expect(messages({ name: " ", defaultPrompt: "" })).toEqual(["模板名称不能为空", "默认 prompt 不能为空"]);
      expect(messages({ name: "长".repeat(81) })).toEqual(["模板名称最多 80 个字"]);
    }
  });
});
