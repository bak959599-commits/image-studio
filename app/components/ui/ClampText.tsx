"use client";

import { useEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import clsx from "clsx";

/** 较长的正文：默认显示几行，放不下时出现“展开”。 */
export function ClampText({ children, lines = 2, className }: { children: ReactNode; lines?: number; className?: string }) {
  const bodyRef = useRef<HTMLSpanElement | null>(null);
  const [expanded, setExpanded] = useState(false);
  const [overflowing, setOverflowing] = useState(false);

  useEffect(() => {
    const body = bodyRef.current;
    if (!body || expanded) {
      return; // 展开后保留“收起”
    }
    const measure = (): void => setOverflowing(body.scrollHeight > body.clientHeight + 1);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(body);
    return () => observer.disconnect();
  }, [children, expanded, lines]);

  return (
    <span className={clsx("clamp-text", className)} data-clamp>
      <span ref={bodyRef} className={clsx("clamp-body", expanded && "expanded")} style={{ "--clamp-lines": lines } as CSSProperties}>
        {children}
      </span>
      {overflowing ? (
        <button
          className="clamp-toggle"
          type="button"
          aria-expanded={expanded}
          // 可能放在整张可点击的卡片里
          onClick={(event) => {
            event.stopPropagation();
            setExpanded((current) => !current);
          }}
          onKeyDown={(event) => event.stopPropagation()}
        >
          {expanded ? "收起" : "展开"}
        </button>
      ) : null}
    </span>
  );
}
