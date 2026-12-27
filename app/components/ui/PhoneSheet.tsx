"use client";

import { useState } from "react";
import type { ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import clsx from "clsx";
import { Drawer } from "@/components/ui/Drawer";
import { phoneLayout, useMediaQuery } from "@/components/ui/use-media-query";

/** 次要内容：桌面直接显示；手机收成一行，点开后在底部面板里操作 */
export function PhoneSheet({ label, summary, title, className, children }: {
  label: string;
  /** 当前状态，显示在右侧 */
  summary?: string;
  title?: string;
  className?: string;
  children: ReactNode;
}) {
  const isPhone = useMediaQuery(phoneLayout);
  const [open, setOpen] = useState(false);
  if (!isPhone) {
    return <>{children}</>;
  }
  return (
    <>
      <button className={clsx("sheet-row", className)} type="button" aria-haspopup="dialog" onClick={() => setOpen(true)}>
        <span>{label}</span>
        {summary ? <small>{summary}</small> : null}
        <ChevronRight size={16} aria-hidden="true" />
      </button>
      <Drawer
        open={open}
        title={title ?? label}
        onClose={() => setOpen(false)}
        footer={<button className="button primary" type="button" onClick={() => setOpen(false)}>完成</button>}
      >
        {children}
      </Drawer>
    </>
  );
}
