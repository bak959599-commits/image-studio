"use client";

import { useEffect } from "react";

/** iPhone 弹出键盘时布局视口不变，贴在底部的操作栏会被盖住；把被遮住的高度写进 --keyboard-inset */
export function useKeyboardInset(): void {
  useEffect(() => {
    const viewport = window.visualViewport;
    if (!viewport) {
      return;
    }
    const update = (): void => {
      // 双指放大时视口也会变小，不能当成键盘
      const covered = viewport.scale > 1.01 ? 0 : window.innerHeight - viewport.height - viewport.offsetTop;
      document.documentElement.style.setProperty("--keyboard-inset", `${covered > 80 ? Math.round(covered) : 0}px`);
    };
    viewport.addEventListener("resize", update);
    viewport.addEventListener("scroll", update);
    return () => {
      viewport.removeEventListener("resize", update);
      viewport.removeEventListener("scroll", update);
    };
  }, []);
}
