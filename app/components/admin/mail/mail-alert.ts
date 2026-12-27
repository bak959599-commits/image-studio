"use client";

import { useSyncExternalStore } from "react";
import { apiJson } from "@/components/client-api";
import type { AdminMailSettings } from "@/lib/mail-types";

// 注册需要验证码、发信却坏了：后台菜单和“邮件与验证码”标签都要提醒，修好之后要一起消失，因此放在组件外面
let alert: string | null = null;
const listeners = new Set<() => void>();

export function setMailAlert(next: string | null): void {
  if (next !== alert) {
    alert = next;
    listeners.forEach((notify) => notify());
  }
}

/** 只是角标，读不到时保持原样，不提示 */
export function refreshMailAlert(): void {
  apiJson<{ settings: AdminMailSettings }>("/api/admin/mail/settings")
    .then(({ settings }) => setMailAlert(settings.alert))
    .catch(() => undefined);
}

export function useMailAlert(): string | null {
  return useSyncExternalStore(
    (notify) => {
      listeners.add(notify);
      return () => listeners.delete(notify);
    },
    () => alert,
    () => null,
  );
}
