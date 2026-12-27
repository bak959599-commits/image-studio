"use client";

import { useSyncExternalStore } from "react";
import { apiJson } from "@/components/client-api";

// 还没有处理的异常通知有几条。后台菜单和“异常通知”标签都要显示，处理完要一起变，因此放在组件外面
let count = 0;
const listeners = new Set<() => void>();

export function setOpenEvents(next: number): void {
  if (next !== count) {
    count = next;
    listeners.forEach((notify) => notify());
  }
}

/** 只是角标，读不到时保持原样，不提示 */
export function refreshOpenEvents(): void {
  apiJson<{ actionTotal: number }>("/api/admin/recharge/events?category=action&status=open&page=1&pageSize=1")
    .then(({ actionTotal }) => setOpenEvents(actionTotal))
    .catch(() => undefined);
}

export function useOpenEvents(): number {
  return useSyncExternalStore(
    (notify) => {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    () => count,
    () => 0,
  );
}
