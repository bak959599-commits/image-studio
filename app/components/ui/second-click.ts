/**
 * 双击时，第一下已经让界面换了内容（结果出来了、弹窗关了、“停用”变成“启用”），第二下会落在刚换上来的东西上：
 * 点到背景会关掉窗口，点到新按钮会多做一步。会话里提交后会自动滚动，第二下会点到别的图的“再生成”，多扣一次费。
 * 半秒左右、差不多同一个位置的第二下，如果第一下点的那个已经不在原处，就不算。它还在的话，连点、点旁边的都照常。
 */
/** 比系统默认的双击间隔（500 毫秒）略长 */
const withinMs = 600;
const mousePx = 8;
/** 手指点两下，位置会差得多一些 */
const touchPx = 28;

export interface Control {
  element: unknown;
  text: string;
  /** 所在的弹窗 */
  container: unknown;
  /** 弹窗里按钮和链接的种类。连着删几行时，补上来的是下一行里同样的按钮，不算换了东西；其他的为空 */
  kind: string;
}

export interface Press {
  at: number;
  x: number;
  y: number;
  isTouch: boolean;
  control: Control;
}

function isSame(a: Control, b: Control): boolean {
  return (a.element === b.element && a.text === b.text) || (a.kind !== "" && a.kind === b.kind && a.container === b.container);
}

/** underFirst 是第一下点的位置上现在的东西 */
export function isStraySecond(first: Press, second: Press, underFirst: Control): boolean {
  const near = first.isTouch || second.isTouch ? touchPx : mousePx;
  return second.at - first.at < withinMs && Math.hypot(second.x - first.x, second.y - first.y) <= near && !isSame(first.control, underFirst);
}

/** 点到的是哪个控件。点标签时浏览器会紧接着再触发一次它对应的勾选框，两次算同一个 */
function controlAt(target: Element | null): Control {
  const container = target?.closest("dialog") ?? null;
  const label = target?.closest("label");
  const element = label?.control ?? target?.closest("button, a, input, select, textarea, summary") ?? container ?? target;
  const isButton = element?.matches("button, a") ?? false;
  const text = isButton ? (element?.textContent ?? "") : "";
  return { element, text, container, kind: isButton && container ? `${element?.tagName} ${element?.getAttribute("class")} ${text}` : "" };
}

/** 只管弹窗里的、弹窗刚关掉时底下的，以及标了 data-swaps 的按钮和区域（点了之后内容会换掉或滚走） */
const guarded = "dialog, .admin-modal-backdrop, [data-swaps]";

/** 在外壳里启用一次，返回取消的函数 */
export function ignoreStraySecondClicks(): () => void {
  let last: (Press & { isGuarded: boolean }) | null = null;
  let isTouch = false;
  const onPointerDown = (event: PointerEvent): void => {
    isTouch = event.pointerType === "touch"; // 较旧的 Safari 在 click 事件里没有 pointerType
  };
  const onClick = (event: MouseEvent): void => {
    if (event.detail === 0 || !(event.target instanceof Element)) {
      last = null; // 键盘或程序触发的点击没有位置
      return;
    }
    const press = { at: event.timeStamp, x: event.clientX, y: event.clientY, isTouch, control: controlAt(event.target), isGuarded: event.target.closest(guarded) !== null };
    if (last && (press.isGuarded || last.isGuarded) && isStraySecond(last, press, controlAt(document.elementFromPoint(last.x, last.y)))) {
      event.preventDefault();
      event.stopImmediatePropagation();
      return; // 仍从第一下算起：一直连点时，很快就恢复
    }
    last = press;
  };
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("click", onClick, true); // 要赶在 React 之前
  return () => {
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("click", onClick, true);
  };
}
