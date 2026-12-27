// 公告的表单：提交前的检查、预览的内容，以及只提交改过的字段。最终以服务端的校验（lib/notice.ts）为准。
import { cleanLine, cleanText, countChars, noticeLimits } from "@/lib/notice-types";
import type { AdminNotice, NoticeAudience, NoticeDisplay, NoticeLevel, SiteNotice } from "@/lib/notice-types";

export interface NoticeDraft {
  enabled: boolean;
  title: string;
  content: string;
  level: NoticeLevel;
  display: NoticeDisplay;
  audience: NoticeAudience;
  /** datetime-local 输入框里的当地时间，为空表示一直显示 */
  expires: string;
}

type NoticeFields = Pick<AdminNotice, "enabled" | "title" | "content" | "level" | "display" | "audience" | "expiresAt">;
export type NoticePatch = Partial<NoticeFields>;
export interface NoticeProblem {
  field: keyof NoticeDraft;
  text: string;
}

export const levelOptions: Array<{ value: NoticeLevel; label: string; detail: string }> = [
  { value: "normal", label: "普通", detail: "蓝色的一般提示" },
  { value: "important", label: "重要", detail: "琥珀色，前面标上“重要”" },
];
export const displayOptions: Array<{ value: NoticeDisplay; label: string; detail: string }> = [
  { value: "bar", label: "页面顶部的横条", detail: "在页头下面，关掉之前一直在" },
  { value: "dialog", label: "弹窗", detail: "每个浏览器只弹一次" },
];
export const audienceOptions: Array<{ value: NoticeAudience; label: string; detail: string }> = [
  { value: "all", label: "所有人", detail: "包括没有登录的，登录页也显示" },
  { value: "members", label: "只有登录用户", detail: "没有登录时看不到" },
];

/** 换成 datetime-local 输入框要的当地时间，精确到分钟 */
export function localTime(iso: string | null): string {
  if (!iso) {
    return "";
  }
  const time = new Date(iso);
  return new Date(time.getTime() - time.getTimezoneOffset() * 60_000).toISOString().slice(0, 16);
}

export const draftOf = ({ audience, content, display, enabled, expiresAt, level, title }: AdminNotice): NoticeDraft => ({ enabled, title, content, level, display, audience, expires: localTime(expiresAt) });

/** 填好的时间换成接口要的 ISO 时间；没有动过就用原来的，免得丢掉秒数被当成改过。没有填完整时为 undefined */
function expiryOf(saved: AdminNotice, { expires }: NoticeDraft): string | null | undefined {
  if (expires === localTime(saved.expiresAt)) {
    return saved.expiresAt;
  }
  const time = expires === "" ? null : new Date(expires);
  return time === null ? null : Number.isNaN(time.getTime()) ? undefined : time.toISOString();
}

/** 只包含改过的字段 */
export function noticePatch(saved: AdminNotice, draft: NoticeDraft): NoticePatch {
  const { audience, content, display, enabled, level, title } = draft;
  const next: NoticePatch = { enabled, title: cleanLine(title), content: cleanText(content), level, display, audience, expiresAt: expiryOf(saved, draft) };
  return Object.fromEntries(Object.entries(next).filter(([field, value]) => value !== saved[field as keyof NoticeFields]));
}

/** 提交前先检查一遍，直接指出是哪一格；没有问题时返回 null */
export function noticeProblem(saved: AdminNotice, draft: NoticeDraft, now = Date.now()): NoticeProblem | null {
  const [title, content, expiresAt] = [cleanLine(draft.title), cleanText(draft.content), expiryOf(saved, draft)];
  if (countChars(title) > noticeLimits.title) return { field: "title", text: `公告标题最多 ${noticeLimits.title} 字，现在有 ${countChars(title)} 字` };
  if (draft.enabled && content === "") return { field: "content", text: "要显示公告，请先填写公告内容" };
  if (countChars(content) > noticeLimits.content) return { field: "content", text: `公告内容最多 ${noticeLimits.content} 字，现在有 ${countChars(content)} 字` };
  if (expiresAt === undefined) return { field: "expires", text: "到期时间没有填完整，请选好日期和时间，或者清空" };
  if (draft.enabled && expiresAt && Date.parse(expiresAt) <= now) return { field: "expires", text: "到期时间已经过了，请改成以后的时间，或者清空" };
  return null;
}

/** 服务端拒绝时，说的是哪一格。例如保存的时候刚好到期 */
export const refusedField = (code: string | null): NoticeProblem["field"] | null => (code === "notice_expired" ? "expires" : code === "notice_content_needed" ? "content" : null);

/** 按现在填的，访客会看到什么 */
export const previewOf = ({ content, level, title }: NoticeDraft): Pick<SiteNotice, "content" | "level" | "title"> => ({ title: cleanLine(title), content: cleanText(content), level });
