"use client";

import { useLayoutEffect, useRef } from "react";
import type { ReactNode } from "react";
import clsx from "clsx";
import { phoneLayout } from "@/components/ui/use-media-query";

/**
 * 后台表格的容器：放得下时是表格，放不下时每条记录排成两行（样式见 [data-layout="rows"]），不出现横向滚动。
 * 按内容实际需要的宽度判断，不用固定断点：有没有侧栏、名字和数字的长短都会影响。
 * 只切换属性，不重新渲染，没保存的输入、勾选和焦点都保留。手机有自己的卡片布局，不在这里处理。
 */
export function FitTable({ className, children }: { className?: string; children: ReactNode }) {
  const wrapRef = useRef<HTMLDivElement | null>(null);
  const rulerRef = useRef<HTMLDivElement | null>(null);

  useLayoutEffect(() => {
    const wrap = wrapRef.current;
    const ruler = rulerRef.current;
    if (!wrap || !ruler) {
      return;
    }
    const fit = (): void => {
      const table = wrap.querySelector("table");
      if (!table || window.matchMedia(phoneLayout).matches) {
        delete wrap.dataset.layout;
        return;
      }
      const scrollY = window.scrollY;
      // 始终按表格形态测量，结果与当前是哪种排法无关，不会来回跳
      wrap.dataset.layout = "table";
      const available = ruler.getBoundingClientRect().width;
      table.style.width = "1px";
      const needed = table.getBoundingClientRect().width;
      table.style.width = "";
      if (needed > available + 0.5) {
        wrap.dataset.layout = "rows";
      }
      if (window.scrollY !== scrollY) {
        window.scrollTo({ top: scrollY, behavior: "instant" }); // 测量时页面短暂变矮，滚动位置会被改掉
      }
    };
    fit();
    const resize = new ResizeObserver(fit);
    resize.observe(ruler); // 高度恒为 0，只在可用宽度变化时触发
    // 在多行输入框里打字也会改动 DOM，但不影响列宽；每次都量的话，行数多时输入会卡
    const content = new MutationObserver((changes) => {
      if (changes.some(({ target }) => !(target instanceof HTMLTextAreaElement || target.parentElement instanceof HTMLTextAreaElement))) {
        fit();
      }
    });
    content.observe(wrap, { childList: true, characterData: true, subtree: true });
    void document.fonts?.ready.then(fit);
    return () => {
      resize.disconnect();
      content.disconnect();
    };
  }, []);

  return (
    <div className={clsx("admin-table-wrap", className)} ref={wrapRef}>
      <div className="table-ruler" ref={rulerRef} aria-hidden="true" />
      {children}
    </div>
  );
}
