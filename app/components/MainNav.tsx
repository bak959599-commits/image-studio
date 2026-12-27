"use client";

import Link from "next/link";
import { useLayoutEffect, useRef, useState } from "react";
import { ChevronDown } from "lucide-react";
import clsx from "clsx";
import { Disclosure } from "@/components/ui/Disclosure";
import { AreaIcon } from "@/components/tone";
import type { Area } from "@/components/tone";
import { phoneLayout, useMediaQuery } from "@/components/ui/use-media-query";

export interface NavItem {
  href: string;
  label: string;
  area: Area;
}

const itemGap = 4;
/** 放不下的项目收进“更多”，文字始终完整；当前页面优先显示在外面 */
export function MainNav({ items, activeHref }: { items: NavItem[]; activeHref: string | null }) {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const rulerRef = useRef<HTMLDivElement | null>(null);
  const [shownHrefs, setShownHrefs] = useState<string[]>(() => items.map((item) => item.href));

  useLayoutEffect(() => {
    const box = boxRef.current;
    const ruler = rulerRef.current;
    if (!box || !ruler) {
      return;
    }
    const fit = (): void => {
      const widths = Array.from(ruler.children, (child) => child.getBoundingClientRect().width);
      const moreWidth = widths.pop() ?? 0;
      const total = (indexes: number[]): number => indexes.reduce((sum, index) => sum + widths[index] + itemGap, -itemGap);
      const room = box.getBoundingClientRect().width;
      const all = items.map((_, index) => index);
      let shown = all;
      if (total(all) > room) {
        const active = items.findIndex((item) => item.href === activeHref);
        shown = active >= 0 ? [active] : [];
        for (const index of all) {
          if (index === active) {
            continue;
          }
          if (total([...shown, index]) + itemGap + moreWidth > room) {
            break;
          }
          shown.push(index);
        }
      }
      const next = all.filter((index) => shown.includes(index)).map((index) => items[index].href);
      setShownHrefs((current) => (current.join() === next.join() ? current : next));
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(box);
    observer.observe(ruler); // 字体加载后宽度会变
    return () => observer.disconnect();
  }, [activeHref, items]);

  const isPhone = useMediaQuery(phoneLayout); // 手机上页头只留一行，全部收进“菜单”
  const shown = isPhone ? [] : items.filter((item) => shownHrefs.includes(item.href));
  const rest = items.filter((item) => !shown.includes(item));

  return (
    <div className="main-nav-box" ref={boxRef}>
      <nav className="main-nav" aria-label="主导航">
        {shown.map((item) => (
          <Link key={item.href} href={item.href} className={clsx("nav-link", item.href === activeHref && "active")} data-area={item.area} aria-current={item.href === activeHref ? "page" : undefined}>
            {item.label}
          </Link>
        ))}
        {rest.length > 0 ? (
          <Disclosure buttonClassName="nav-link nav-more" button={<>{isPhone ? "菜单" : "更多"}<ChevronDown size={15} aria-hidden="true" /></>}>
            {rest.map((item) => (
              <Link key={item.href} href={item.href} className={clsx("nav-link", item.href === activeHref && "active")} data-area={item.area} aria-current={item.href === activeHref ? "page" : undefined}>
                <AreaIcon area={item.area} />
                {item.label}
              </Link>
            ))}
          </Disclosure>
        ) : null}
      </nav>
      {/* 只用来量每一项的实际宽度 */}
      <div className="main-nav-ruler" aria-hidden="true">
        <div ref={rulerRef}>
          {items.map((item) => <span key={item.href} className="nav-link">{item.label}</span>)}
          <span className="nav-link nav-more">更多<ChevronDown size={15} /></span>
        </div>
      </div>
    </div>
  );
}
