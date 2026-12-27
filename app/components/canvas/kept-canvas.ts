import type { CanvasSession } from "./session";

/** 上次打开的画布。离开画布页时可能还没存完，或提交还没答复，所以放在组件外面留着，回来时接着用，不能重新读 */
let kept: CanvasSession | null = null;

export const keptCanvas = (): CanvasSession | null => kept;

const ask = (event: Event): void => event.preventDefault();

/** 有改动存不上时，刷新、关闭、在这个标签页登录都会丢掉它们，让浏览器先问一下 */
function watchUnload(): void {
  if (kept?.stuck) {
    window.addEventListener("beforeunload", ask);
  } else {
    window.removeEventListener("beforeunload", ask);
  }
}

/** 换成另一份画布，原来那份不再用了。离开画布页以后仍然会问，直到存好 */
export function keepCanvas(session: CanvasSession | null): void {
  if (session === kept) {
    return;
  }
  kept?.close();
  kept = session;
  session?.subscribe(watchUnload);
  watchUnload();
}

const leaveWarning = "画布有改动还没有保存上。离开画布后，如果在这个标签页里登录、刷新或关闭页面，这些改动就会丢失。确定离开吗？";

/** 点这里会不会离开画布页 */
function leavesPage(event: MouseEvent): boolean {
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>("a[href]") : null;
  return (
    link !== null && link.target !== "_blank" && !link.hasAttribute("download") && link.pathname !== window.location.pathname &&
    !event.ctrlKey && !event.metaKey && !event.shiftKey
  );
}

/** 有改动存不上时，点站内链接先问一下。返回停止的函数 */
export function guardLinks(session: Pick<CanvasSession, "stuck">): () => void {
  const onClick = (event: MouseEvent): void => {
    if (session.stuck && leavesPage(event) && !window.confirm(leaveWarning)) {
      event.preventDefault();
      event.stopPropagation();
    }
  };
  document.addEventListener("click", onClick, true); // 要赶在站内跳转之前
  return () => document.removeEventListener("click", onClick, true);
}
