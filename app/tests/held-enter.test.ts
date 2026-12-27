import { describe, expect, test } from "bun:test";
import { isHeldEnter } from "../components/ui/held-enter";

/** 只认得测试里用到的这几种选择器 */
const element = (tag: string, attributes: Record<string, string> = {}): Pick<Element, "matches"> => ({
  matches: (selectors: string) => selectors.split(", ").some((selector) => {
    const [, name, attribute, value] = /^([a-z]*)(?:\[(\w+)="(\w+)"\])?$/.exec(selector) ?? [];
    return (!name || name === tag) && (!attribute || attributes[attribute] === value);
  }),
});

describe("holding Enter", () => {
  const held = { key: "Enter", repeat: true };

  test("does not press a button, a link or anything acting as a button again", () => {
    for (const target of [element("button"), element("a"), element("summary"), element("article", { role: "button" }), element("input", { type: "submit" })]) {
      expect(isHeldEnter(held, target)).toBe(true);
    }
  });

  test("a single press, other keys and text fields are left alone", () => {
    expect(isHeldEnter({ key: "Enter", repeat: false }, element("button"))).toBe(false);
    expect(isHeldEnter({ key: " ", repeat: true }, element("button"))).toBe(false);
    for (const target of [element("textarea"), element("input", { type: "text" }), element("input", { type: "password" }), element("div"), null]) {
      expect(isHeldEnter(held, target)).toBe(false);
    }
  });
});
