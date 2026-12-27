"use client";

import { useEffect } from "react";

/** 浮动提示条里的成功消息：过几秒自动收起，不一直压在页面、大图和页头上。错误消息不受影响 */
export function useAutoDismiss(message: string, clear: (value: string) => void, visibleMs = 5_000): void {
  useEffect(() => {
    if (!message) {
      return;
    }
    const timer = window.setTimeout(() => clear(""), visibleMs);
    return () => window.clearTimeout(timer);
  }, [clear, message, visibleMs]);
}
