"use client";

import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { CSSProperties, ReactNode } from "react";
import clsx from "clsx";

const pageStep = 24;

/** 图片按原比例排成等宽的几列，每张放进当前最短的一列。长列表滚动到底部时再继续显示 */
export function Masonry<T>({ items, itemKey, ratioOf, render, className, hasMore = false, onMore, columnWidth = 240, textHeight = 130 }: {
  items: T[];
  itemKey: (item: T) => string;
  /** 高 ÷ 宽 */
  ratioOf: (item: T) => number;
  render: (item: T) => ReactNode;
  className?: string;
  /** 服务器上还有更多；显示完已有的内容后调用 onMore */
  hasMore?: boolean;
  onMore?: () => void;
  columnWidth?: number;
  /** 图片下方文字的大致高度，只用来估算哪一列最短 */
  textHeight?: number;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const endRef = useRef<HTMLDivElement | null>(null);
  const [width, setWidth] = useState(0);
  const [limit, setLimit] = useState(pageStep);
  const columnCount = Math.max(2, Math.floor((width + 20) / (columnWidth + 20)));

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (!box) {
      return;
    }
    const measure = (): void => setWidth(box.clientWidth);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(box);
    return () => observer.disconnect();
  }, []);

  function more(): void {
    if (limit < items.length) {
      setLimit((current) => current + pageStep);
    } else {
      onMore?.();
    }
  }

  useEffect(() => {
    const end = endRef.current;
    if (!end) {
      return;
    }
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) {
          more();
        }
      },
      { rootMargin: "800px" },
    );
    observer.observe(end);
    return () => observer.disconnect();
  });

  const itemWidth = width / columnCount;
  const columns = Array.from({ length: columnCount }, () => ({ height: 0, items: [] as T[] }));
  for (const item of items.slice(0, limit)) {
    const shortest = columns.reduce((best, column) => (column.height < best.height - 1 ? column : best));
    shortest.items.push(item);
    shortest.height += itemWidth * ratioOf(item) + textHeight;
  }

  return (
    <>
      <div ref={boxRef} className={clsx("masonry", className)} style={{ "--columns": columnCount } as CSSProperties}>
        {width > 0
          ? columns.map((column, index) => (
              <div className="masonry-column" key={index}>
                {column.items.map((item) => <div key={itemKey(item)}>{render(item)}</div>)}
              </div>
            ))
          : null}
      </div>
      {limit < items.length || hasMore ? (
        <div className="masonry-more" ref={endRef}>
          <button className="button" type="button" onClick={more}>加载更多</button>
        </div>
      ) : null}
    </>
  );
}
