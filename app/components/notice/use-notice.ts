"use client";

import { useCallback, useEffect, useState } from "react";
import { serverNow } from "@/components/server-clock";
import { noticeCookie } from "@/lib/notice-types";
import type { SiteNotice } from "@/lib/notice-types";

const yearInSeconds = 365 * 24 * 60 * 60;
/** 定时器最多约 24.8 天，更久的会立刻触发。那么久以后到期的不用等，切回这个页面时会重新读取 */
const longestTimer = 2 ** 31 - 1;

const readSeen = (): string | null => document.cookie.match(new RegExp(`(?:^|; )${noticeCookie}=([^;]*)`))?.[1] ?? null;

/**
 * 外壳里的站点公告：现在显示什么、关掉之后怎么再看到。
 * 关掉过的那一版记在 cookie 里，首屏由 app/layout.tsx 读出来，不会先闪一下再消失。
 */
export function useNotice(initial: SiteNotice | null, initialSeen: string | null) {
  const [notice, setNotice] = useState(initial);
  const [seen, setSeen] = useState(initialSeen);
  /** 关掉之后又点开来看 */
  const [isReading, setReading] = useState(false);
  const isSeen = notice !== null && notice.version === seen;
  const seenVersion = isSeen ? notice.version : null;

  // 每次打开页面都重新写一遍：Safari 只把脚本写的 cookie 保留 7 天
  useEffect(() => {
    if (seenVersion) {
      document.cookie = `${noticeCookie}=${seenVersion}; path=/; max-age=${yearInSeconds}; samesite=lax`;
    }
  }, [seenVersion]);

  const receive = useCallback((next: SiteNotice | null) => {
    setNotice(next);
    setSeen((current) => readSeen() ?? current); // 可能刚在另一个标签页里关掉
    if (!next) {
      setReading(false);
    }
  }, []);

  useEffect(() => {
    const now = serverNow(); // 浏览器的系统时间可能不准；还没有和服务器对过时间时先不管，读到站点设置后会再来一次
    if (!notice?.expiresAt || now === null) {
      return;
    }
    const left = Date.parse(notice.expiresAt) - now;
    if (left > longestTimer) {
      return;
    }
    const timer = window.setTimeout(() => receive(null), Math.max(0, left));
    return () => window.clearTimeout(timer);
  }, [notice, receive]);

  const open = notice !== null && (isReading || (notice.display === "dialog" && !isSeen));
  /** 关掉横条或弹窗，这一版就不再自己出现 */
  const close = (): void => {
    setSeen(notice?.version ?? null);
    setReading(false);
  };

  return {
    receive,
    /** 要显示的横条，没有时为 null */
    bar: notice?.display === "bar" && !isSeen ? notice : null,
    // 公告被撤下、弹窗跟着收起时也会触发 onClose，那时不算看过
    dialog: { notice, open, onClose: () => open && close() },
    close,
    /** 关掉之后再看一遍；不需要入口时为 null */
    reopen: isSeen ? () => setReading(true) : null,
  };
}
