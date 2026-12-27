import type { CanvasCommands } from "./commands";

/** 剪贴板里画布内容的类型。粘贴时会重新核对内容，别的网站放进来的看不懂就不用 */
export const clipboardType = "application/x-image-studio-canvas+json";

/**
 * 键盘和剪贴板现在归谁，按最后一次点击或得到焦点的地方算，不能只看事件从哪里发出：没有焦点时都从 body 发出。
 * 页头、弹窗里的按键不归画布管。否则在弹窗里按 Ctrl+V，密码会变成画布上的便签，还会存到服务器。
 * flow：画布里面；stage：画布的工具条；panel：两侧面板，或刚打开页面、哪里都还没点过；outside：其余。
 */
type KeyArea = "flow" | "stage" | "panel" | "outside";

let area: KeyArea = "panel";
/** 最后点的、或得到焦点的是个按钮 */
let isOnButton = false;
const watchers = new Set<() => void>();

/** 下拉菜单挂在 body 下，按打开它的那个按钮算 */
function openerOf(target: EventTarget | null): EventTarget | null {
  const list = target instanceof Element ? target.closest(".select-menu-popover")?.querySelector("[role='listbox']") : null;
  return list ? document.querySelector(`[aria-controls="${list.id}"]`) : target;
}

function areaOf(target: EventTarget | null): KeyArea {
  const inside = (selector: string): boolean => target instanceof Element && target.closest(selector) !== null;
  return inside(".canvas-flow") ? "flow" : inside(".canvas-stage, .canvas-stage-toolbar") ? "stage" : inside(".canvas-workspace") ? "panel" : "outside";
}

function setArea(next: KeyArea): void {
  if (next !== area) {
    area = next;
    watchers.forEach((watcher) => watcher());
  }
}

/** 焦点在画布里。库在整个页面上监听空格（按住平移），焦点在别处时要关掉它 */
export const canvasFocus = {
  subscribe: (watcher: () => void): (() => void) => {
    watchers.add(watcher);
    return () => watchers.delete(watcher);
  },
  get: (): boolean => area === "flow",
};

/** 有弹窗挡在前面时，后面的画布什么都不接 */
const isCovered = (): boolean => document.querySelector("dialog[open], [aria-modal='true']") !== null;

const isField = (target: EventTarget | null): boolean =>
  target instanceof HTMLElement && (target.isContentEditable || target.closest("input, textarea, select, [role='listbox'], [role='menu'], [role='combobox'][aria-expanded='true']") !== null);
/** 剪贴板事件不一定从有焦点的地方发出，两处都看 */
const isTyping = (event: Event): boolean => isField(event.target) || isField(document.activeElement);

/** 不带 Ctrl 的键（删除、字母）只在焦点真的在画布里时有效：焦点在工具条、面板的按钮上时，删除键不能删掉画布里的内容 */
export const isForCanvas = (event: Event): boolean => area === "flow" && !isCovered() && !isTyping(event);

const imageFiles = (data: DataTransfer | null): File[] => Array.from(data?.files ?? []).filter((file) => file.type.startsWith("image/"));

export interface KeyOptions {
  onPasteFiles: (files: File[]) => void;
  onPointerMode: (mode: "select" | "pan") => void;
  onAddNote: () => void;
}

/**
 * 画布的快捷键和复制粘贴，返回停止监听的函数。方向键移动由库处理，只对有焦点的节点有效。
 * 复制粘贴用浏览器的 copy、paste 事件：不需要剪贴板权限，可以跨标签页，和粘贴截图共用系统剪贴板，最后复制的是什么就粘贴什么。
 */
export function listenToCanvasKeys(commands: CanvasCommands, { onAddNote, onPasteFiles, onPointerMode }: KeyOptions): () => void {
  const { session } = commands;
  const { store } = session;
  const focused = document.activeElement;
  setArea(focused && focused !== document.body ? areaOf(focused) : "panel");
  isOnButton = false;

  const onMove = (event: Event): void => {
    const target = openerOf(event.target);
    setArea(areaOf(target));
    isOnButton = target instanceof Element && target.closest("button, a, summary") !== null;
  };
  /** 在画布里或它的工具条上，而且不是在打字 */
  const isWorkingOnCanvas = (event: Event): boolean => (area === "flow" || area === "stage") && !isCovered() && !isTyping(event);
  /**
   * 刚点了侧栏的按钮（生成、加入画布）就撤销，撤的是画布。不接的话，浏览器会去撤销提示词框里的字。
   * 只有撤销和重做这样；粘贴、删除、全选等在侧栏时仍然不归画布。
   */
  const isUndoAfterButton = (event: KeyboardEvent, key: string): boolean => (key === "z" || key === "y") && area === "panel" && isOnButton && !isCovered() && !isTyping(event);

  const onKeyDown = (event: KeyboardEvent): void => {
    if (event.altKey || event.isComposing) {
      return;
    }
    if (event.key === "Escape") {
      if (area !== "outside" && !isCovered() && !isTyping(event)) {
        commands.clearSelection(); // 页头菜单和弹窗里的 Esc 只用来关掉它们自己
      }
      return;
    }
    const key = event.key.toLowerCase();
    const withCommand: Record<string, () => void> = {
      z: () => (event.shiftKey ? session.redo() : session.undo()),
      y: () => session.redo(),
      a: commands.selectAll,
      d: commands.duplicate,
      g: event.shiftKey ? commands.ungroup : () => void (store.get().selection.size > 0 && commands.addFrame()),
      "0": commands.zoomTo100,
      "=": commands.zoomIn,
      "-": commands.zoomOut,
    };
    const alone: Record<string, () => void> = {
      delete: commands.remove,
      backspace: commands.remove,
      v: () => onPointerMode("select"),
      h: () => onPointerMode("pan"),
      n: onAddNote,
      "]": () => commands.reorder("front"),
      "[": () => commands.reorder("back"),
      "!": commands.fit, // Shift+1
    };
    const run = event.ctrlKey || event.metaKey ? (isWorkingOnCanvas(event) || isUndoAfterButton(event, key)) && withCommand[key] : isForCanvas(event) && alone[key];
    if (run) {
      event.preventDefault();
      run();
    }
  };

  const onCopy = (event: ClipboardEvent): void => {
    if (!isWorkingOnCanvas(event) || window.getSelection()?.toString()) {
      return; // 不归画布管，或在复制页面上的文字
    }
    const text = event.type === "cut" ? commands.cut() : commands.copy();
    if (text && event.clipboardData) {
      event.clipboardData.setData(clipboardType, text);
      event.preventDefault();
    }
  };

  /**
   * 文字和画布内容只在用户正在操作画布时才贴：贴错了会存到服务器上，而剪贴板里可能是密码。
   * 焦点在两侧面板、或刚打开页面时，只收图片：整个页面只有画布收图片，不会是想贴到别处。
   */
  const onPaste = (event: ClipboardEvent): void => {
    if (area === "outside" || isCovered() || isTyping(event)) {
      return;
    }
    const sure = isWorkingOnCanvas(event);
    const data = event.clipboardData;
    const files = imageFiles(data);
    const text = data?.getData("text/plain").trim() ?? "";
    if (!(sure && commands.pasteText(data?.getData(clipboardType) ?? ""))) {
      if (files.length > 0 && (sure || !text)) {
        onPasteFiles(files);
      } else if (sure && text) {
        commands.addNote(text.slice(0, 4000)); // 只当文字，不去识别网址
      } else {
        return;
      }
    }
    event.preventDefault();
  };

  window.addEventListener("focusin", onMove, true);
  window.addEventListener("pointerdown", onMove, true);
  window.addEventListener("keydown", onKeyDown);
  window.addEventListener("copy", onCopy);
  window.addEventListener("cut", onCopy);
  window.addEventListener("paste", onPaste);
  return () => {
    window.removeEventListener("focusin", onMove, true);
    window.removeEventListener("pointerdown", onMove, true);
    window.removeEventListener("keydown", onKeyDown);
    window.removeEventListener("copy", onCopy);
    window.removeEventListener("cut", onCopy);
    window.removeEventListener("paste", onPaste);
  };
}
