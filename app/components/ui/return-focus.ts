/**
 * 弹窗关掉之后，焦点回到打开它之前的按钮。浏览器自带的做法在这里常常失效：
 * 点了“保存设置”，按钮先变成禁用、丢了焦点，之后密码框才出现；页头的明细在弹窗出现时已经收起。
 */
const kept = 12;
const recent: HTMLElement[] = [];

/** 在外壳里启用一次，返回取消的函数 */
export function rememberFocus(): () => void {
  const onFocus = (event: FocusEvent): void => {
    if (event.target instanceof HTMLElement) {
      recent.push(event.target);
      recent.splice(0, recent.length - kept);
    }
  };
  document.addEventListener("focusin", onFocus, true);
  return () => document.removeEventListener("focusin", onFocus, true);
}

/** 在收起的面板里时，用打开面板的那个按钮 */
function reachable(element: HTMLElement): HTMLElement | null {
  if (!element.isConnected) {
    return null;
  }
  if (element.getClientRects().length > 0) {
    return element;
  }
  const panel = element.closest("[hidden][id]");
  return panel ? document.querySelector<HTMLElement>(`[aria-controls="${panel.id}"]`) : null;
}

/** 弹窗关掉之后调用。原来的按钮可能还要等一会儿才恢复可用 */
export function returnFocus(tries = 20): void {
  const current = document.activeElement;
  if (current && current !== document.body) {
    return; // 浏览器已经放好了，或者接着打开了另一个弹窗
  }
  let target: HTMLElement | null = null;
  for (let index = recent.length - 1; index >= 0 && !target; index -= 1) {
    target = reachable(recent[index]);
  }
  if (!target?.matches('button, a, summary, [role="button"]')) {
    return; // 不放回输入框：手机上会弹出键盘
  }
  if (!target.matches(":disabled")) {
    target.focus({ preventScroll: true });
  } else if (tries > 0) {
    window.setTimeout(returnFocus, 50, tries - 1);
  }
}
