"use client";

import { useCallback, useSyncExternalStore } from "react";

/** 与 globals.css 里手机样式的断点一致 */
export const phoneLayout = "(max-width: 640px), (max-width: 1023px) and (max-height: 500px)";

/** 列表和编辑区上下排列的断点（含手机）：编辑表单改在面板里打开，否则会落在很长的列表下面 */
export const stackedLayout = "(max-width: 860px), (max-width: 1023px) and (max-height: 500px)";

export function useMediaQuery(query: string): boolean {
  const subscribe = useCallback(
    (notify: () => void) => {
      const media = window.matchMedia(query);
      media.addEventListener("change", notify);
      return () => media.removeEventListener("change", notify);
    },
    [query],
  );
  return useSyncExternalStore(subscribe, () => window.matchMedia(query).matches, () => false);
}
