"use client";

import type { ReactNode } from "react";
import Link from "next/link";
import clsx from "clsx";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { AdminShell } from "./AdminShell";
import type { AdminSection } from "./AdminShell";

interface Tab {
  key: string;
  href: string;
  label: string;
  /** 标题下面的一句说明 */
  description: string;
}

/** 一个栏目下有几页时，标题下面用标签切换。counts 是标签后面的待处理数 */
export function TabbedAdmin({ section, label, tabs, active, counts = {}, actions, children }: {
  section: AdminSection;
  label: string;
  tabs: readonly Tab[];
  active: string;
  counts?: Record<string, number>;
  actions?: ReactNode;
  children: ReactNode;
}) {
  const current = tabs.find(({ key }) => key === active) ?? tabs[0];
  return (
    <AdminShell active={section} title={current.label} description={current.description} actions={actions}>
      <nav className="page-tabs" aria-label={label}>
        {tabs.map((tab) => (
          <Link key={tab.key} href={tab.href} className={clsx(tab.key === active && "active")} aria-current={tab.key === active ? "page" : undefined}>
            {tab.label}
            {counts[tab.key] > 0 ? <span className="nav-count" aria-label={`${counts[tab.key]} 条需要处理`}>{counts[tab.key]}</span> : null}
          </Link>
        ))}
      </nav>
      {children}
    </AdminShell>
  );
}

export function Pager({ total, page, pageSize, unit, onOpen }: { total: number; page: number; pageSize: number; unit: string; onOpen: (page: number) => void }) {
  const pages = Math.max(1, Math.ceil(total / pageSize));
  return (
    <div className="admin-pagination">
      <span>共 {total} {unit}，第 {page} / {pages} 页</span>
      <button className="button" type="button" onClick={() => onOpen(page - 1)} disabled={page <= 1}><ChevronLeft size={16} aria-hidden="true" />上一页</button>
      <button className="button" type="button" onClick={() => onOpen(page + 1)} disabled={page >= pages}>下一页<ChevronRight size={16} aria-hidden="true" /></button>
    </div>
  );
}

/** 列表第一次读到之前。不写的话，空白或“共 0 条”看起来像是没有数据 */
export function ListLoading() {
  return <div className="empty-state" role="status"><span>正在加载…</span></div>;
}
