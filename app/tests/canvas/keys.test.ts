import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { canvasFocus, clipboardType, isForCanvas, listenToCanvasKeys } from "../../components/canvas/canvas-keys";
import type { CanvasCommands } from "../../components/canvas/commands";

/**
 * 键盘和剪贴板归谁。没有浏览器，用够用的假元素：每个元素只知道自己在哪些选择器里面。
 * 真实浏览器里的焦点和剪贴板另外在浏览器检查里验证。
 */
class FakeElement {
  isContentEditable = false;
  /** listId：自己是下拉菜单里的一项时，那个列表的 id */
  constructor(private readonly inside: string[], private readonly listId = "") {}
  querySelector(): { id: string } | null { return this.listId ? { id: this.listId } : null; }
  closest(selector: string): FakeElement | null {
    return selector.split(",").some((part) => this.inside.includes(part.trim())) ? this : null;
  }
}
const body = new FakeElement([]);
const workspace = [".canvas-workspace"];
const places = {
  node: new FakeElement([".canvas-flow", ".canvas-stage", ...workspace]),
  noteText: new FakeElement(["textarea", ".canvas-flow", ".canvas-stage", ...workspace]),
  toolbar: new FakeElement([".canvas-stage", ...workspace]),
  topToolbar: new FakeElement([".canvas-stage-toolbar", ...workspace]),
  contextMenu: new FakeElement(["[role='menu']", ".canvas-stage", ...workspace]),
  generateButton: new FakeElement(["button", ...workspace]),
  prompt: new FakeElement(["textarea", ...workspace]),
  modelButton: new FakeElement(["button", ...workspace]),
  modelButtonOpen: new FakeElement(["button", "[role='combobox'][aria-expanded='true']", ...workspace]),
  modelOption: new FakeElement(["[role='listbox']", ".select-menu-popover"], "model-list"),
  headerOption: new FakeElement(["[role='listbox']", ".select-menu-popover"], "header-list"),
  strayOption: new FakeElement(["[role='listbox']", ".select-menu-popover"], "gone-list"),
  panelText: new FakeElement(workspace),
  fundsPanel: new FakeElement(["button"]),
  headerSearch: new FakeElement(["input"]),
  headerMenu: new FakeElement(["[role='menu']"]),
  dialogButton: new FakeElement(["dialog"]),
  dialogPassword: new FakeElement(["input", "dialog"]),
};
type Place = keyof typeof places;
const outside: Place[] = ["prompt", "modelButtonOpen", "contextMenu", "fundsPanel", "headerSearch", "headerMenu", "headerOption", "strayOption"];

const listeners = new Map<string, Set<(event: object) => void>>();
const page = { activeElement: body, body, modal: false, querySelector: (selector: string) => {
  if (selector === '[aria-controls="model-list"]') return places.modelButton;
  if (selector === '[aria-controls="header-list"]') return places.fundsPanel;
  return page.modal && selector.includes("dialog[open]") ? places.dialogButton : null;
} };
const globals = globalThis as unknown as Record<string, unknown>;
const saved = Object.fromEntries(["window", "document", "Element", "HTMLElement"].map((name) => [name, globals[name]]));
let done: string[] = [];
let stop = (): void => undefined;

const emit = (type: string, event: object) => {
  let prevented = false;
  for (const listener of listeners.get(type) ?? []) listener({ type, preventDefault: () => { prevented = true; }, ...event });
  return prevented;
};
/** 点一下：先按下，能得到焦点的再得到焦点；不能的焦点落到 body */
const click = (place: Place, focusable = true) => {
  emit("pointerdown", { target: places[place] });
  page.activeElement = focusable ? places[place] : body;
  if (focusable) emit("focusin", { target: places[place] });
};
/** 用 Tab 或程序移过去，没有点击 */
const focus = (place: Place) => { page.activeElement = places[place]; emit("focusin", { target: places[place] }); };
const press = (key: string, extra: object = {}) => emit("keydown", { key, target: page.activeElement, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, isComposing: false, ...extra });
const ctrl = (key: string, extra: object = {}) => press(key, { ctrlKey: true, ...extra });
const image = { type: "image/png", name: "截图.png" };
const clipboard = (data: { text?: string; nodes?: string; files?: object[] } = {}) => {
  const set: Record<string, string> = {};
  return { set, files: data.files ?? [], getData: (type: string) => (type === clipboardType ? data.nodes : type === "text/plain" ? data.text : "") ?? "", setData: (type: string, text: string) => { set[type] = text; } };
};
const paste = (data: Parameters<typeof clipboard>[0], target: object = page.activeElement) => emit("paste", { target, clipboardData: clipboard(data) });

const everything = (): void => {
  for (const key of ["a", "d", "z", "y", "g", "0", "=", "-"]) ctrl(key);
  ctrl("z", { shiftKey: true });
  for (const key of ["Delete", "Backspace", "v", "h", "n", "]", "[", "!", " ", "ArrowLeft", "ArrowDown", "Escape"]) press(key);
  emit("copy", { target: page.activeElement, clipboardData: clipboard() });
  emit("cut", { target: page.activeElement, clipboardData: clipboard() });
  paste({ text: "my-login-password" });
  paste({ nodes: "[节点]", text: "x" });
  paste({ files: [image] });
};

beforeEach(() => {
  listeners.clear();
  page.modal = false;
  page.activeElement = body;
  done = [];
  Object.assign(globals, {
    Element: FakeElement, HTMLElement: FakeElement, document: page,
    window: {
      addEventListener: (type: string, listener: (event: object) => void) => listeners.set(type, (listeners.get(type) ?? new Set()).add(listener)),
      removeEventListener: (type: string, listener: (event: object) => void) => listeners.get(type)?.delete(listener),
      getSelection: () => null,
    },
  });
  const note = (name: string) => () => { done.push(name); };
  const commands = {
    session: { undo: note("undo"), redo: note("redo"), store: { get: () => ({ selection: new Set(["a"]) }) } },
    selectAll: note("selectAll"), duplicate: note("duplicate"), addFrame: note("addFrame"), ungroup: note("ungroup"), remove: note("remove"), clearSelection: note("clearSelection"),
    zoomTo100: note("zoomTo100"), zoomIn: note("zoomIn"), zoomOut: note("zoomOut"), fit: note("fit"), reorder: (to: string) => done.push(to),
    copy: () => { done.push("copy"); return "[节点]"; }, cut: () => { done.push("cut"); return "[节点]"; },
    pasteText: (text: string) => { if (text) done.push("nodes"); return Boolean(text); }, addNote: (text: string) => { done.push(`note:${text}`); return ""; },
  } as unknown as CanvasCommands;
  stop = listenToCanvasKeys(commands, { onAddNote: note("addNote"), onPasteFiles: (files) => done.push(`files:${files.length}`), onPointerMode: (mode) => done.push(mode) });
});
afterEach(() => {
  stop();
  Object.assign(globals, saved);
});

describe("归画布的时候", () => {
  test("焦点在节点上：快捷键、复制、剪切、粘贴都有效", () => {
    click("node");
    everything();
    expect(done).toEqual([
      "selectAll", "duplicate", "undo", "redo", "addFrame", "zoomTo100", "zoomIn", "zoomOut", "redo",
      "remove", "remove", "select", "pan", "addNote", "front", "back", "fit", "clearSelection", "copy", "cut", "note:my-login-password", "nodes", "files:1",
    ]);
  });

  test("有焦点的节点被剪切、删掉以后，焦点落到 body：仍能粘贴和撤销", () => {
    click("node");
    page.activeElement = body;
    ctrl("z");
    paste({ nodes: "[节点]" });
    press("Delete");
    expect(done).toEqual(["undo", "nodes", "remove"]);
  });

  test("焦点在画布的工具条上（包括上方的适配、清空）：带 Ctrl 的和粘贴有效，删除键和字母键无效", () => {
    for (const place of ["toolbar", "topToolbar"] as const) {
      done = [];
      click(place);
      ctrl("z");
      paste({ text: "便签" });
      press("Delete");
      press("Backspace");
      press("n");
      expect([place, done]).toEqual([place, ["undo", "note:便签"]]);
    }
  });

  test("处理过的按键不再交给浏览器，没处理的照旧", () => {
    click("node");
    expect([ctrl("a"), press("Delete"), press("q")]).toEqual([true, true, false]);
    click("fundsPanel");
    expect([ctrl("a"), ctrl("d"), press("Delete"), paste({ text: "x" })]).toEqual([false, false, false, false]);
  });
});

describe("不归画布的时候", () => {
  test("有弹窗开着：什么都不做，不管焦点落在哪里；关掉后点一下画布就恢复", () => {
    for (const place of ["dialogButton", "dialogPassword", "node", "toolbar", "generateButton"] as const) {
      click("node");
      page.modal = true;
      focus(place);
      everything();
      expect([place, done]).toEqual([place, []]);
      page.activeElement = body; // 点了弹窗里不能得到焦点的文字
      everything();
      expect([place, done]).toEqual([place, []]);
      page.modal = false;
    }
    click("node");
    ctrl("z");
    paste({ text: "便签" });
    expect(done).toEqual(["undo", "note:便签"]);
  });

  test("弹窗关掉，焦点回到页头或 body：没有回到画布之前仍然不接", () => {
    click("node");
    click("fundsPanel");
    page.modal = true;
    focus("dialogButton");
    page.modal = false;
    focus("fundsPanel");
    everything();
    page.activeElement = body;
    everything();
    expect(done).toEqual([]);
  });

  test("焦点在页头的搜索框、余额面板、菜单，或面板的输入框、下拉列表里：什么都不做", () => {
    for (const place of outside) {
      for (const move of [click, focus]) {
        done = [];
        click("node");
        move(place);
        everything();
        expect([place, done]).toEqual([place, []]);
      }
    }
  });

  test("点了页头的空白处，焦点落到 body：也不算画布", () => {
    click("node");
    click("fundsPanel", false);
    everything();
    expect(done).toEqual([]);
  });

  test("在便签里打字：按键和粘贴都归输入框", () => {
    click("noteText");
    everything();
    expect(done).toEqual([]);
  });

  test("粘贴事件从输入框发出时，不管焦点记在哪里都不接", () => {
    click("node");
    paste({ text: "密码" }, places.dialogPassword);
    expect(done).toEqual([]);
    click("noteText"); // 反过来：焦点在便签的输入框里，事件却从 body 发出
    paste({ text: "便签里的字" }, body);
    ctrl("z", { target: body });
    expect(done).toEqual([]);
  });
});

describe("两侧面板，和刚打开还没点过的时候", () => {
  test("只收图片：文字可能是密码，画布内容也不贴；Esc 仍能取消选中", () => {
    for (const start of [() => undefined, () => click("generateButton")]) {
      done = [];
      start();
      paste({ text: "my-login-password" });
      paste({ nodes: "[节点]" });
      paste({ files: [image], text: "表格里的文字" });
      for (const key of ["a", "d", "g", "0", "=", "-"]) ctrl(key);
      for (const key of ["Delete", "Backspace", "v", "h", "n"]) press(key);
      emit("copy", { target: page.activeElement, clipboardData: clipboard() });
      emit("cut", { target: page.activeElement, clipboardData: clipboard() });
      expect(done).toEqual([]);
      paste({ files: [image] });
      press("Escape");
      expect(done).toEqual(["files:1", "clearSelection"]);
    }
  });

  test("刚点过侧栏的按钮：只有撤销和重做归画布，并拦住浏览器去撤销提示词框里的字", () => {
    for (const after of [() => undefined, () => { page.activeElement = body; }]) { // 有的浏览器点按钮不给焦点；有的按钮点完就没了
      done = [];
      click("generateButton");
      after();
      expect([ctrl("z"), ctrl("Z", { shiftKey: true }), ctrl("y"), press("z")]).toEqual([true, true, true, false]);
      expect(done).toEqual(["undo", "redo", "redo"]);
    }
  });

  test("提示词框里、下拉菜单开着、点了侧栏的文字、哪里都没点过、有弹窗时：撤销仍归浏览器", () => {
    const cases: Array<() => void> = [
      () => undefined, () => click("prompt"), () => { click("generateButton"); focus("prompt"); }, () => { click("modelButton"); focus("modelButtonOpen"); },
      () => { click("generateButton"); click("panelText", false); }, () => click("fundsPanel"), () => { click("generateButton"); page.modal = true; },
    ];
    for (const [index, prepare] of cases.entries()) {
      prepare();
      expect([index, ctrl("z"), ctrl("y"), done]).toEqual([index, false, false, []]);
      page.modal = false;
    }
  });

  test("用鼠标在侧栏的下拉菜单里选完：和点了打开它的按钮一样，图片能贴、Esc 取消选中、能撤销", () => {
    focus("modelButton");
    emit("pointerdown", { target: places.modelOption }); // 菜单挂在 body 下，焦点一直留在按钮上，不会再有别的事件
    paste({ text: "my-login-password" });
    paste({ files: [image] });
    press("Escape");
    ctrl("z");
    expect(done).toEqual(["files:1", "clearSelection", "undo"]);
  });

  test("开始监听时焦点已经在页头：不当作画布页面自己的", () => {
    stop();
    page.activeElement = places.fundsPanel;
    stop = listenToCanvasKeys({ session: { store: {} } } as unknown as CanvasCommands, { onAddNote: () => done.push("n"), onPasteFiles: () => done.push("files"), onPointerMode: () => done.push("mode") });
    paste({ files: [image] });
    press("n");
    expect(done).toEqual([]);
  });
});

test("按住空格平移只在焦点在画布里时打开，换了地方会通知", () => {
  let told = 0;
  const leave = canvasFocus.subscribe(() => { told += 1; });
  expect(canvasFocus.get()).toBe(false);
  click("node");
  expect([canvasFocus.get(), told]).toEqual([true, 1]);
  click("node");
  focus("dialogButton");
  expect([canvasFocus.get(), told]).toEqual([false, 2]);
  leave();
});

test("删连线用的判断和删节点一样", () => {
  const event = () => ({ target: page.activeElement }) as unknown as Event;
  click("node");
  expect(isForCanvas(event())).toBe(true);
  page.modal = true;
  expect(isForCanvas(event())).toBe(false);
  page.modal = false;
  click("toolbar");
  expect(isForCanvas(event())).toBe(false);
});

test("停止监听以后不再处理", () => {
  click("node");
  stop();
  everything();
  expect(done).toEqual([]);
});
