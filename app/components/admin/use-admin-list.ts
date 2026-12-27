"use client";

import { useCallback, useEffect, useState } from "react";
import { ResponseOrder } from "@/components/polling";
import { reportFailure } from "@/components/session";

/** 后台列表：读取、刷新，晚到的旧结果不覆盖新的。load 变化时（例如筛选条件变了）自动重新读取 */
export function useAdminList<T>(load: () => Promise<T>, failure: string) {
  const [requests] = useState(() => new ResponseOrder());
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);

  const reload = useCallback(async (): Promise<void> => {
    const sent = requests.next();
    setLoading(true);
    try {
      const loaded = await load();
      if (requests.accept(sent)) {
        setData(loaded);
        setError("");
      }
    } catch (caught) {
      if (requests.accept(sent)) {
        setError(reportFailure(caught, failure));
      }
    } finally {
      setLoading(false);
    }
  }, [failure, load, requests]);
  useEffect(() => void reload(), [reload]);

  return { data, error, loading, reload };
}
