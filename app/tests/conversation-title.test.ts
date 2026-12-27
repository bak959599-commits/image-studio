import { describe, expect, test } from "bun:test";
import { fullTitle, promptTitleLimit, repeatsTitle, titleFromPrompt } from "../lib/conversation-title";

const long = "二千五百年前，柏拉图，苏格拉底，亚里士多德，坐在雅典街边的小酒馆里讨论什么是美。".repeat(4);

describe("conversation title", () => {
  test("keeps short prompts and cuts long ones", () => {
    expect(titleFromPrompt("  白底\n 产品图 ", "新会话")).toBe("白底 产品图");
    expect(titleFromPrompt(" \n ", "新会话")).toBe("新会话");
    expect(titleFromPrompt(long, "新会话")).toBe(`${long.slice(0, promptTitleLimit)}...`);
  });

  test("restores the full text of titles cut at any length", () => {
    const oldTitle = `${long.slice(0, 28)}...`;
    expect(fullTitle(oldTitle, [null, "另一条提示词", long])).toBe(long);
    expect(fullTitle(titleFromPrompt(`${long}\n第二行`, ""), [`${long}\n第二行`])).toBe(`${long} 第二行`);
  });

  test("leaves titles alone when the prompt is not available", () => {
    expect(fullTitle("白底产品图...", ["红色背景"])).toBe("白底产品图...");
    expect(fullTitle("白底产品图", ["白底产品图，加阴影"])).toBe("白底产品图");
  });

  test("detects a prompt that only repeats the title", () => {
    expect(repeatsTitle("白底 产品图", "白底\n产品图")).toBe(true);
    expect(repeatsTitle("白底 产品图", "白底 产品图，加阴影")).toBe(false);
  });
});
