"use client";

import { useEffect, useRef } from "react";
import type { ReactNode } from "react";

/**
 * 弹窗里操作之后出现的说明：出现或换了内容时滚动到看得见的位置。
 * 手机上弹窗较矮，说明可能在按钮下面或已经滚出去，不滚过去会被漏看。
 */
export function DialogNote({ tone, note, toTop = false, children }: {
  tone: "error" | "success" | "info";
  /** 内容变化时重新滚动 */
  note: string;
  /** 后面还有要一起看的内容：滚到最上面，而不只是露出来 */
  toTop?: boolean;
  children?: ReactNode;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    ref.current?.scrollIntoView({ block: toTop ? "start" : "nearest", behavior: "smooth" });
  }, [note, toTop]);
  return (
    <div ref={ref} className={`action-message ${tone} platform-text`} role={tone === "error" ? "alert" : "status"}>
      {children ?? note}
    </div>
  );
}
