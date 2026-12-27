import { afterEach, beforeEach, expect, test } from "bun:test";
import { acceptDrag, blockStrayFiles, libraryDragType } from "../../components/canvas/drag-drop";

/** 拖动要由真实的浏览器决定能不能放下，那部分在浏览器检查里用真实的拖动序列验证。这里只看收什么、挡什么 */
const drag = (...types: string[]) => {
  const event = { defaultPrevented: false, dataTransfer: { types, dropEffect: "copy" }, preventDefault: () => { event.defaultPrevented = true; } };
  return event as typeof event & DragEvent;
};
const listeners = new Map<string, (event: DragEvent) => void>();
const { window: before } = globalThis as unknown as { window: unknown };
beforeEach(() => {
  Object.assign(globalThis, { window: { addEventListener: (type: string, run: (event: DragEvent) => void) => listeners.set(type, run), removeEventListener: (type: string) => listeners.delete(type) } });
});
afterEach(() => { Object.assign(globalThis, { window: before }); });

test("画布收文件和左侧素材，并允许浏览器放下；往便签里拖文字、没有内容的不管", () => {
  for (const [types, expected] of [[["Files"], true], [["text/html", "Files"], true], [[libraryDragType], true], [["text/plain"], false], [[], false]] as const) {
    const event = drag(...types);
    expect([types, acceptDrag(event), event.defaultPrevented]).toEqual([types, expected, expected]);
  }
  expect(acceptDrag({ dataTransfer: null, preventDefault: () => undefined })).toBe(false);
});

test("掉在画布以外的文件：dragover 和 drop 都挡掉；画布已经收下的、拖文字的不动", () => {
  const stop = blockStrayFiles();
  for (const type of ["dragover", "drop"]) {
    const [stray, taken, text, library] = [drag("Files"), drag("Files"), drag("text/plain"), drag(libraryDragType)];
    acceptDrag(taken);
    for (const event of [stray, taken, text, library]) listeners.get(type)?.(event);
    expect([type, stray, taken, text, library].map((item) => (typeof item === "string" ? item : [item.defaultPrevented, item.dataTransfer.dropEffect]))).toEqual([type, [true, "none"], [true, "copy"], [false, "copy"], [false, "copy"]]);
  }
  stop();
  expect(listeners.size).toBe(0);
});
