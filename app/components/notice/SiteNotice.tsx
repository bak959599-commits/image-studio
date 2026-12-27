"use client";

import { Fragment } from "react";
import { Megaphone, X } from "lucide-react";
import { ClampText } from "@/components/ui/ClampText";
import { Drawer } from "@/components/ui/Drawer";
import { splitLinks } from "@/lib/notice-types";
import type { SiteNotice } from "@/lib/notice-types";

type NoticeWords = Pick<SiteNotice, "content" | "level" | "title">;

export const defaultNoticeTitle = "站点公告";

/** 公告一律按纯文字渲染，只有 http、https 的网址变成链接。不要改成 dangerouslySetInnerHTML */
export function NoticeText({ text }: { text: string }) {
  return splitLinks(text).map(({ href, text: part }, index) =>
    href ? <a key={index} href={href} target="_blank" rel="noopener noreferrer">{part}</a> : <Fragment key={index}>{withGaps(part)}</Fragment>,
  );
}

/** 空行单独包起来：横条只有两行，收起时不显示空行，否则第二行是空的 */
const withGaps = (text: string) => text.split(/\n(\n+)/).map((part, index) => (index % 2 === 1 ? <Fragment key={index}>{"\n"}<span className="notice-gap">{part}</span></Fragment> : part));

const Important = () => <span className="badge warning">重要</span>;

/** 页头下面的一条，最多两行，放不下时可以展开 */
export function NoticeBar({ notice: { content, level, title }, onClose }: { notice: NoticeWords; onClose: () => void }) {
  return (
    <section className="notice-bar" data-level={level} aria-label={defaultNoticeTitle}>
      <Megaphone size={16} aria-hidden="true" />
      <ClampText>
        {level === "important" ? <Important /> : null}
        {title ? <strong>{`${title} `}</strong> : null}
        <NoticeText text={content} />
      </ClampText>
      <button className="icon-button ghost" type="button" onClick={onClose} aria-label="知道了，关闭公告" title="知道了，关闭公告">
        <X size={16} aria-hidden="true" />
      </button>
    </section>
  );
}

/** 弹窗里的内容，后台的预览也用它 */
export function NoticeBody({ content, level }: Omit<NoticeWords, "title">) {
  return (
    <div className="notice-body" data-level={level}>
      {level === "important" ? <Important /> : null}
      <p><NoticeText text={content} /></p>
    </div>
  );
}

export function NoticeDialog({ notice, open, onClose }: { notice: NoticeWords | null; open: boolean; onClose: () => void }) {
  return (
    <Drawer center open={open && notice !== null} title={notice?.title || defaultNoticeTitle} onClose={onClose}>
      {notice ? <NoticeBody {...notice} /> : null}
      <div className="dialog-actions">
        <button className="button primary" type="button" data-autofocus="" onClick={onClose}>知道了</button>
      </div>
    </Drawer>
  );
}

/** 关掉之后再看一遍的入口：只是一个图标，不占地方。手机上在余额的明细里 */
export function NoticeButton({ onClick }: { onClick: () => void }) {
  return (
    <button className="icon-button ghost" type="button" onClick={onClick} aria-label={defaultNoticeTitle} title={defaultNoticeTitle}>
      <Megaphone size={16} aria-hidden="true" />
    </button>
  );
}
