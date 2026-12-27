"use client";

import { useSearchParams } from "next/navigation";

/** 筛选条件放在地址里：别的页面可以直接链接过来，刷新后也还在。改条件时回到第一页。完整的卡密不能放进来 */
export function useUrlFilters() {
  const params = useSearchParams();
  const search = params.toString();
  const go = (next: URLSearchParams): void => {
    const query = next.toString(); // 不用 next.size：Safari 17、Chrome 113 才有
    window.history.replaceState(null, "", window.location.pathname + (query && `?${query}`));
  };
  return {
    get: (name: string): string => params.get(name) ?? "",
    page: Math.max(1, Math.floor(Number(params.get("page"))) || 1),
    /** 条件有变化时跟着变，可作为依赖 */
    search,
    set(change: Record<string, string>): void {
      const next = new URLSearchParams(search);
      next.delete("page");
      for (const [name, value] of Object.entries(change)) {
        if (value) next.set(name, value);
        else next.delete(name);
      }
      go(next);
    },
    openPage(page: number): void {
      const next = new URLSearchParams(search);
      next.set("page", String(page));
      go(next);
    },
  };
}
