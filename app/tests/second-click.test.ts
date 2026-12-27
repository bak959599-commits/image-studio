import { describe, expect, test } from "bun:test";
import { isStraySecond } from "../components/ui/second-click";
import type { Control, Press } from "../components/ui/second-click";

describe("the second half of a double click", () => {
  const dialog = {};
  const button = (text: string, container: unknown = dialog): Control => ({ element: {}, text, container, kind: `BUTTON button ${text}` });
  const backdrop: Control = { element: dialog, text: "", container: dialog, kind: "" };
  const submit = button("生成");
  const copyAll = button("复制全部");
  const first: Press = { at: 1000, x: 100, y: 100, isTouch: false, control: submit };
  const later = (change: Partial<Press>): Press => ({ ...first, at: 1200, ...change });

  test("is ignored when what was pressed is no longer there", () => {
    expect(isStraySecond(first, later({ control: backdrop }), backdrop)).toBe(true);
    expect(isStraySecond(first, later({ control: copyAll, x: 104, y: 97 }), copyAll)).toBe(true);
    const toggled = { ...submit, text: "启用", kind: "BUTTON button 启用" };
    expect(isStraySecond(first, later({ control: toggled }), toggled)).toBe(true); // 同一个按钮，已经换了意思
  });

  test("a finger is less precise than a mouse", () => {
    expect(isStraySecond({ ...first, isTouch: true }, later({ control: copyAll, x: 115, isTouch: true }), copyAll)).toBe(true);
    expect(isStraySecond({ ...first, isTouch: true }, later({ control: copyAll, x: 130, isTouch: true }), copyAll)).toBe(false);
    expect(isStraySecond(first, later({ control: copyAll, x: 115 }), copyAll)).toBe(false);
  });

  test("ordinary clicks still count", () => {
    expect(isStraySecond(first, later({}), submit)).toBe(false); // 同一个按钮连点
    expect(isStraySecond({ ...first, isTouch: true }, later({ control: copyAll, x: 120, isTouch: true }), submit)).toBe(false); // 第一个还在，点的是旁边的
    expect(isStraySecond(first, later({ at: 1600, control: copyAll }), copyAll)).toBe(false); // 过了半秒
  });

  test("removing one row after another works, also when the next row has a new button", () => {
    const next = button("生成");
    expect(isStraySecond(first, later({ control: next }), next)).toBe(false);
    const elsewhere = button("生成", {});
    expect(isStraySecond(first, later({ control: elsewhere }), elsewhere)).toBe(true); // 另一个弹窗里的同名按钮
  });
});
