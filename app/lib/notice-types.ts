// 站点公告的类型、文字处理和前后端共用的规则，不能引用 node 的模块。

export const noticeLimits = { title: 60, content: 2000 };

/** 看过的是哪一版公告。放在 cookie 里而不是 localStorage：服务器要知道关掉过没有，否则关掉过的人每次打开页面都会先闪一下横条 */
export const noticeCookie = "image_gen_notice";

export const noticeLevels = ["normal", "important"] as const;
export type NoticeLevel = (typeof noticeLevels)[number];
/** bar：页头下面的横条；dialog：弹窗 */
export const noticeDisplays = ["bar", "dialog"] as const;
export type NoticeDisplay = (typeof noticeDisplays)[number];
/** all：包括没有登录的；members：只有登录用户 */
export const noticeAudiences = ["all", "members"] as const;
export type NoticeAudience = (typeof noticeAudiences)[number];

/** 给访客的公告。没有要显示的、已经到期的、这个人不能看的，都是 null */
export interface SiteNotice {
  /** 标题或内容改过就换一个，用来判断这一版看过没有 */
  version: string;
  title: string;
  content: string;
  level: NoticeLevel;
  display: NoticeDisplay;
  /** 页面一直开着时，到时间自己收起 */
  expiresAt: string | null;
}

export interface AdminNotice extends SiteNotice {
  enabled: boolean;
  audience: NoticeAudience;
  /** 开着，但已经到期，不再显示 */
  expired: boolean;
}

// ---- 文字 ----

/** 看不见、会打乱显示的字符：控制字符、改变文字方向的符号、零宽空格、不成对的半个字。表情里的连接符不在其中 */
const hidden = /[\p{Cc}\p{Cs}\u200b\u202a-\u202e\u2066-\u2069\ufeff]/gu;

/** 单行文字：换行和制表符变成空格，去掉控制字符 */
export const cleanLine = (text: string): string => text.replace(/[\s\u2028\u2029]+/g, " ").replace(hidden, "").trim();

/** 多行文字：保留换行，其余同上 */
export const cleanText = (text: string): string =>
  text
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replace(/\t/g, " ")
    .split("\n")
    .map((line) => line.replace(hidden, "").trimEnd())
    .join("\n")
    .replace(/^\n+|\n+$/g, "");

/** 按看到的字数算，一个表情多半是一个字 */
export const countChars = (text: string): number => [...text].length;

export interface NoticePart {
  text: string;
  /** 是网址时才有 */
  href?: string;
}

/** 网址只认英文字符：中文多半紧跟在网址后面，不隔空格。复制出来的网址里，中文已经是 %E4 这样的写法 */
const address = /https?:\/\/[^\s<>"'`\\\u0000-\u0020\u007f-\uffff]+/gi;

/** 句末的标点不算网址；括号成对时才算，例如 https://example.com/a_(b) */
function withoutTail(url: string): string {
  let end = url.length;
  for (;;) {
    const last = url[end - 1];
    const text = url.slice(0, end);
    const opening = { ")": "(", "]": "[", "}": "{" }[last];
    const isStray = opening !== undefined && text.split(last).length > text.split(opening).length;
    if (!isStray && !/[.,;:!?*_~|]/.test(last)) {
      return text;
    }
    end -= 1;
  }
}

function isWebAddress(url: string): boolean {
  try {
    const { hostname, protocol } = new URL(url);
    return hostname !== "" && (protocol === "http:" || protocol === "https:");
  } catch {
    return false;
  }
}

/** 把文字拆成普通文字和网址，由界面逐段渲染。只认 http 和 https，其他写法一律是普通文字 */
export function splitLinks(text: string): NoticePart[] {
  const parts: NoticePart[] = [];
  let from = 0;
  for (const match of text.matchAll(address)) {
    const url = withoutTail(match[0]);
    if (!isWebAddress(url)) {
      continue;
    }
    if (match.index > from) {
      parts.push({ text: text.slice(from, match.index) });
    }
    parts.push({ text: url, href: url });
    from = match.index + url.length;
  }
  if (from < text.length) {
    parts.push({ text: text.slice(from) });
  }
  return parts;
}
