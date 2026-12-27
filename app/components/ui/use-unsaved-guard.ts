"use client";

import { useEffect } from "react";

const unsavedPrompt = "有未保存的修改，离开后会丢失。确定离开吗？";

let isLeaving = false;

/** 之后离开页面时不再提醒，例如登录已经失效、马上要去登录页 */
export function leaveWithoutAsking(): void {
  isLeaving = true;
}

/** 关闭 / 刷新页面，以及点击站内链接时提醒 */
export function useUnsavedChangesGuard(dirty: boolean): void {
  useEffect(() => {
    if (!dirty) {
      return;
    }
    const handleBeforeUnload = (event: BeforeUnloadEvent): void => {
      if (!isLeaving) {
        event.preventDefault();
      }
    };
    const handleClick = (event: MouseEvent): void => {
      const link = event.target instanceof Element ? event.target.closest("a[href]") : null;
      const opensElsewhere = link?.getAttribute("target") === "_blank" || event.ctrlKey || event.metaKey || event.shiftKey;
      if (link && !opensElsewhere && !window.confirm(unsavedPrompt)) {
        event.preventDefault();
        event.stopPropagation();
      }
    };
    window.addEventListener("beforeunload", handleBeforeUnload);
    document.addEventListener("click", handleClick, true);
    return () => {
      window.removeEventListener("beforeunload", handleBeforeUnload);
      document.removeEventListener("click", handleClick, true);
    };
  }, [dirty]);
}
