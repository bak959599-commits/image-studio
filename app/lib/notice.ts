// 站点公告：同一时间只有一条，存在 app_settings.site_notice。
import { randomBytes } from "node:crypto";
import { z } from "zod";
import { assertActiveAdmin } from "./admin-security";
import { CodedError } from "./coded-error";
import { atomic, getAppSetting, nowIso, setAppSetting } from "./db";
import { cleanLine, cleanText, countChars, noticeAudiences, noticeDisplays, noticeLevels, noticeLimits } from "./notice-types";
import type { AdminNotice, SiteNotice } from "./notice-types";

const text = (name: string, max: number, clean: (value: string) => string) =>
  z.string({ invalid_type_error: `${name}必须是文字` }).transform(clean).refine((value) => countChars(value) <= max, `${name}最多 ${max} 字`);

/** 没有提交的字段保持不变 */
export const updateNoticeSchema = z
  .object({
    enabled: z.boolean({ invalid_type_error: "“显示公告”只能是开或关" }).optional(),
    title: text("公告标题", noticeLimits.title, cleanLine).optional(),
    content: text("公告内容", noticeLimits.content, cleanText).optional(),
    level: z.enum(noticeLevels, { errorMap: () => ({ message: "请选择公告的级别" }) }).optional(),
    display: z.enum(noticeDisplays, { errorMap: () => ({ message: "请选择公告的展示方式" }) }).optional(),
    audience: z.enum(noticeAudiences, { errorMap: () => ({ message: "请选择谁能看到公告" }) }).optional(),
    /** 为 null 时一直显示 */
    expiresAt: z
      .string({ invalid_type_error: "到期时间的格式不正确" })
      .datetime({ offset: true, message: "到期时间的格式不正确" })
      .transform((value) => new Date(value).toISOString())
      .nullable()
      .optional(),
  })
  .strict();
export type UpdateNoticeInput = z.output<typeof updateNoticeSchema>;

const savedSchema = z.object({
  enabled: z.boolean(),
  title: z.string(),
  content: z.string(),
  level: z.enum(noticeLevels),
  display: z.enum(noticeDisplays),
  audience: z.enum(noticeAudiences),
  expiresAt: z.string().datetime().nullable(),
  version: z.string(),
});
type SavedNotice = z.output<typeof savedSchema>;

const nothing: SavedNotice = { enabled: false, title: "", content: "", level: "normal", display: "bar", audience: "all", expiresAt: null, version: "" };

/** 每个页面的外壳都要读它：内容损坏时当作没有公告，不能让整个网站打不开 */
function readSaved(): SavedNotice {
  try {
    return savedSchema.parse(JSON.parse(getAppSetting("site_notice") ?? "null"));
  } catch {
    return nothing;
  }
}

const isExpired = ({ expiresAt }: SavedNotice): boolean => expiresAt !== null && Date.parse(expiresAt) <= Date.now();

const forVisitors = ({ content, display, expiresAt, level, title, version }: SavedNotice): SiteNotice => ({ version, title, content, level, display, expiresAt });

/** 现在给这个访客看的公告。“只有登录用户”的在这里就拦住，没有登录的请求拿不到；其他时候不用去查登录 */
export function getVisibleNotice(isSignedIn: () => boolean): SiteNotice | null {
  const saved = readSaved();
  const isShowing = saved.enabled && saved.content !== "" && !isExpired(saved);
  return isShowing && (saved.audience === "all" || isSignedIn()) ? forVisitors(saved) : null;
}

const forAdmin = (saved: SavedNotice): AdminNotice => ({ ...forVisitors(saved), enabled: saved.enabled, audience: saved.audience, expired: saved.enabled && isExpired(saved) });

export const getAdminNotice = (): AdminNotice => forAdmin(readSaved());

export function updateNotice(adminId: string, input: UpdateNoticeInput): AdminNotice {
  return atomic(() => {
    const { email } = assertActiveAdmin(adminId);
    const current = readSaved();
    const next: SavedNotice = { ...current, ...input };
    if (next.enabled && next.content === "") {
      throw new CodedError("要显示公告，请先填写公告内容", 400, "notice_content_needed");
    }
    if (next.enabled && isExpired(next)) {
      throw new CodedError("到期时间已经过了，请改成以后的时间，或者清空", 400, "notice_expired");
    }
    const changed = (Object.keys(input) as Array<keyof UpdateNoticeInput>).filter((field) => next[field] !== current[field]);
    if (changed.length > 0) {
      // 只有文字变了才算新的一版，关掉过的人会再看到；开关、级别、展示方式、谁能看到和到期时间都不算
      if (changed.includes("title") || changed.includes("content")) {
        next.version = randomBytes(6).toString("hex");
      }
      setAppSetting("site_notice", JSON.stringify(next));
      console.log(`site notice changed by ${email} at ${nowIso()}: ${changed.join(", ")} (now ${next.enabled ? "on" : "off"}, version ${next.version || "none"})`);
    }
    return forAdmin(next);
  });
}
