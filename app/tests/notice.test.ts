import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { audienceOptions, displayOptions, draftOf, levelOptions, localTime, noticePatch, noticeProblem, previewOf } from "../components/admin/notice/notice-form";
import type { NoticeDraft } from "../components/admin/notice/notice-form";
import { siteProblem } from "../components/admin/site-form";
import { NoticeBar, NoticeBody, NoticeText } from "../components/notice/SiteNotice";
import { cleanLine, cleanText, countChars, noticeAudiences, noticeDisplays, noticeLevels, splitLinks } from "../lib/notice-types";
import type { AdminNotice } from "../lib/notice-types";

const linksIn = (text: string): string[] => splitLinks(text).flatMap(({ href }) => (href ? [href] : []));

describe("网址变成链接", () => {
  test("只认 http 和 https", () => {
    expect(linksIn("见 https://example.com/a?b=1&c=2#d 和 HTTP://Example.com")).toEqual(["https://example.com/a?b=1&c=2#d", "HTTP://Example.com"]);
    for (const text of ["javascript:alert(1)", "JaVaScRiPt://example.com/%0aalert(1)", "data:text/html,<script>1</script>", "vbscript:x", "ftp://example.com", "file:///c:/a", "//example.com", "www.example.com", "mailto:a@example.com", "https:/example.com", "https://", "http://?x", "java\nscript:alert(1)"]) {
      expect({ text, links: linksIn(text) }).toEqual({ text, links: [] });
    }
    // 只有后面那一段是网址
    expect(splitLinks("javascript:https://example.com")).toEqual([{ text: "javascript:" }, { text: "https://example.com", href: "https://example.com" }]);
  });

  test("紧跟着的中文和标点不算在内，成对的括号算", () => {
    expect(linksIn("请看https://example.com/a。谢谢")).toEqual(["https://example.com/a"]);
    expect(linksIn("打开https://example.com/a查看，或（https://example.com/b）")).toEqual(["https://example.com/a", "https://example.com/b"]);
    expect(linksIn("See https://example.com/a. Or (https://example.com/b), “https://example.com/c”!")).toEqual(["https://example.com/a", "https://example.com/b", "https://example.com/c"]);
    expect(linksIn("https://example.com/wiki/A_(b) https://example.com/%E4%B8%AD")).toEqual(["https://example.com/wiki/A_(b)", "https://example.com/%E4%B8%AD"]);
    expect(linksIn('https://example.com/"onmouseover="alert(1) https://example.com/<b>')).toEqual(["https://example.com/", "https://example.com/"]);
  });

  test("拆开之后拼起来还是原文", () => {
    for (const text of ["", "没有网址", "https://example.com", "a https://example.com/x). b\nhttp://a.b c", "https://https://", "((((https://example.com))))"]) {
      expect(splitLinks(text).map((part) => part.text).join("")).toBe(text);
    }
  });
});

describe("显示", () => {
  test("内容一律是纯文字，链接在新窗口打开", () => {
    const evil = '<img src=x onerror=alert(1)> <a href="javascript:alert(1)">x</a> https://example.com/?a=1&b=<script>';
    const html = renderToStaticMarkup(createElement(NoticeText, { text: evil }));
    expect(html).toBe('&lt;img src=x onerror=alert(1)&gt; &lt;a href=&quot;javascript:alert(1)&quot;&gt;x&lt;/a&gt; <a href="https://example.com/?a=1&amp;b=" target="_blank" rel="noopener noreferrer">https://example.com/?a=1&amp;b=</a>&lt;script&gt;');
  });

  test("重要的除了颜色还有文字；没有标题也能显示；换行和空行都在", () => {
    const bar = (level: "normal" | "important", title: string) => renderToStaticMarkup(createElement(NoticeBar, { notice: { level, title, content: "一\n二\n\n\n三" }, onClose: () => undefined }));
    expect(bar("important", "<b>标题</b>")).toContain('<span class="badge warning">重要</span><strong>&lt;b&gt;标题&lt;/b&gt; </strong>');
    expect(/重要|<strong>/.test(bar("normal", ""))).toBe(false);
    for (const html of [bar("normal", ""), renderToStaticMarkup(createElement(NoticeBody, { level: "normal", content: "一\n二\n\n\n三" }))]) {
      expect(html.replace(/<[^>]*>/g, "")).toContain("一\n二\n\n\n三");
    }
  });
});

test("去掉控制字符，保留换行和表情", () => {
  expect(cleanLine(" a\tb\r\nc\u0000\u202e ")).toBe("a b c");
  expect(cleanText("\r\n　　缩进\t a \r\nb\u0085\u2029c\u0007\n\n")).toBe("　　缩进  a\nb\nc");
  expect(cleanText("👩‍💻\ud800x")).toBe("👩‍💻x");
  expect([countChars("🎉🎉"), countChars("ab字")]).toEqual([2, 3]);
});

describe("后台的表单", () => {
  const saved: AdminNotice = { version: "1", title: "标题", content: "内容", level: "normal", display: "bar", audience: "all", enabled: true, expiresAt: "2027-01-02T03:04:05.678Z", expired: false };
  const edit = (change: Partial<NoticeDraft>): NoticeDraft => ({ ...draftOf(saved), ...change });
  const now = Date.parse("2027-01-01T00:00:00Z");

  test("只提交改过的；没有动过的到期时间不会因为去掉了秒数而算改过", () => {
    expect(noticePatch(saved, draftOf(saved))).toEqual({});
    expect(noticePatch(saved, edit({ title: " 标题 ", content: "内容\r\n" }))).toEqual({});
    expect(noticePatch(saved, edit({ enabled: false, level: "important", expires: "" }))).toEqual({ enabled: false, level: "important", expiresAt: null });
    expect(noticePatch(saved, edit({ expires: "2027-03-04T05:06" }))).toEqual({ expiresAt: new Date("2027-03-04T05:06").toISOString() });
    expect([localTime(null), new Date(localTime(saved.expiresAt)).toISOString()]).toEqual(["", "2027-01-02T03:04:00.000Z"]);
  });

  test("指出是哪一格", () => {
    const problems: Array<[Partial<NoticeDraft>, string | undefined]> = [
      [{}, undefined],
      [{ title: "字".repeat(61) }, "title"],
      [{ title: "🎉".repeat(60) }, undefined],
      [{ content: " \n " }, "content"],
      [{ content: " \n ", enabled: false }, undefined],
      [{ content: "字".repeat(2001), enabled: false }, "content"],
      [{ expires: "incomplete" }, "expires"],
      [{ expires: "2020-01-01T00:00" }, "expires"],
      [{ expires: "2020-01-01T00:00", enabled: false }, undefined],
      [{ expires: "" }, undefined],
    ];
    for (const [change, field] of problems) {
      expect({ change, field: noticeProblem(saved, edit(change), now)?.field }).toEqual({ change, field: field as never });
    }
    expect(noticeProblem(saved, edit({ content: "字".repeat(2003) }), now)?.text).toBe("公告内容最多 2000 字，现在有 2003 字");
    expect(noticeProblem(saved, draftOf(saved), Date.parse("2028-01-01T00:00:00Z"))?.field).toBe("expires"); // 开着却已经到期
  });

  test("预览的是整理之后的文字；每个选项都有说明", () => {
    expect(previewOf(edit({ title: " 新\n标题 ", content: "\n新内容\u0000\n" }))).toEqual({ title: "新 标题", content: "新内容", level: "normal" });
    expect([levelOptions, displayOptions, audienceOptions].map((options) => options.map(({ value }) => value as string))).toEqual([[...noticeLevels], [...noticeDisplays], [...noticeAudiences]]);
  });
});

test("站点设置指出是哪一格", () => {
  const form = { siteTitle: "小站", siteSubtitle: "介绍", creditUnit: "积分", usdCnyRate: 7.2, priceMarkup: 1.2, imageRetentionDays: 0 };
  expect(siteProblem(form)).toBeNull();
  const cases: Array<[Partial<typeof form>, string, RegExp]> = [
    [{ siteTitle: " \n" }, "siteTitle", /^请填写站点标题$/],
    [{ siteTitle: "字".repeat(81) }, "siteTitle", /最多 80 个字，现在有 81 个/],
    [{ siteSubtitle: "" }, "siteSubtitle", /^请填写站点副标题$/],
    [{ creditUnit: "" }, "creditUnit", /^请填写积分名称$/],
    [{ usdCnyRate: Number.NaN }, "usdCnyRate", /0\.1 到 1000/],
    [{ priceMarkup: 0 }, "priceMarkup", /0\.1 到 100/],
    [{ imageRetentionDays: 1.5 }, "imageRetentionDays", /0 到 3650 的整数/],
  ];
  for (const [change, field, text] of cases) {
    const problem = siteProblem({ ...form, ...change });
    expect(problem?.field as string).toBe(field);
    expect(text.test(problem?.text ?? "")).toBe(true);
  }
});
