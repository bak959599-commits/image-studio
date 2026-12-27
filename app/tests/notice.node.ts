// 站点公告的接口，以及站点名称的校验。
import { test } from "node:test";
import assert from "node:assert/strict";
import * as noticeRoute from "../app/api/admin/notice/route";
import * as adminSettingsRoute from "../app/api/admin/settings/route";
import * as siteRoute from "../app/api/site-settings/route";
import * as db from "../lib/db";
import type { AdminNotice, SiteNotice } from "../lib/notice-types";
import { addUser, admin, later, outputs, send } from "./fixtures/mail-harness";

const save = (body: unknown, userId: string | null = admin): Promise<{ status: number; body: { notice: AdminNotice; error: string; code?: string } }> => send(noticeRoute.PUT, userId, { method: "PUT", body });
const read = (userId: string | null = admin): Promise<{ status: number; body: { notice: AdminNotice } }> => send(noticeRoute.GET, userId, { method: "GET" });
/** 访客从公开接口拿到的公告；userId 为 null 表示没有登录 */
const visible = async (userId: string | null = null): Promise<SiteNotice | null> => (await send(siteRoute.GET, userId, { method: "GET" })).body.notice;
const inAnHour = () => new Date(Date.now() + 3_600_000).toISOString();

test("there is no notice until an admin turns one on", async () => {
  assert.equal(await visible(), null);
  assert.equal(await visible(admin), null);
  assert.deepEqual((await read()).body.notice, { version: "", title: "", content: "", level: "normal", display: "bar", expiresAt: null, enabled: false, audience: "all", expired: false });
  // 只写好、没有打开，访客看不到
  assert.equal((await save({ title: "维护", content: "今晚维护" })).status, 200);
  assert.equal(await visible(), null);
  const { body } = await save({ enabled: true });
  assert.deepEqual(await visible(), { version: body.notice.version, title: "维护", content: "今晚维护", level: "normal", display: "bar", expiresAt: null });
});

test("only an admin may read or change it", async () => {
  const member = addUser("member");
  for (const [who, status] of [[member, 403], [null, 401]] as const) {
    assert.equal((await save({ enabled: true, content: "冒充的公告" }, who)).status, status);
    assert.equal((await read(who)).status, status);
  }
  assert.equal(await visible(), null);
  assert.equal(db.getAppSetting("site_notice"), null);
});

test("a notice for members never reaches someone who has not signed in", async () => {
  const member = addUser("member");
  await save({ enabled: true, title: "只给会员", content: "内部的消息", audience: "members", display: "dialog" });
  const anonymous = await send(siteRoute.GET, null, { method: "GET" });
  assert.equal(anonymous.body.notice, null);
  assert.ok(!/会员|内部|members/.test(JSON.stringify(anonymous.body)));
  assert.equal(await visibleWithToken("no-such-session"), null);
  assert.equal((await visible(member))?.content, "内部的消息");
  // 被停用的账号等于没有登录
  db.updateUser(member, { status: "disabled" });
  assert.equal(await visible(member), null);
  // 答复与登录有关，不能让中间的缓存留给别人
  const { NextRequest } = await import("next/server");
  assert.equal((await siteRoute.GET(new NextRequest("https://site.example/api/site-settings"))).headers.get("cache-control"), "private, no-store");
});

const visibleWithToken = async (session: string): Promise<SiteNotice | null> => (await send(siteRoute.GET, null, { method: "GET", session })).body.notice;

test("it disappears by itself when it expires", async () => {
  const expiresAt = inAnHour();
  assert.equal((await save({ enabled: true, content: "限时", expiresAt })).status, 200);
  assert.equal((await visible())?.expiresAt, expiresAt);
  await later(3_599_000, async () => assert.equal((await visible())?.content, "限时"));
  await later(3_601_000, async () => {
    assert.equal(await visible(), null);
    assert.equal(await visible(admin), null);
    assert.deepEqual([(await read()).body.notice.enabled, (await read()).body.notice.expired], [true, true]);
    // 到期之后再改，要先处理到期时间；关掉则不用
    const refused = await save({ title: "改一下" });
    assert.deepEqual([refused.status, refused.body.code], [400, "notice_expired"]);
    assert.match(refused.body.error, /到期时间已经过了/);
    assert.equal((await save({ expiresAt: null })).status, 200);
    assert.equal((await visible())?.content, "限时");
    assert.equal((await save({ enabled: false, expiresAt })).body.notice.expired, false);
  });
});

test("only new words make a new version", async () => {
  const { version } = (await save({ enabled: true, title: "标题", content: "内容" })).body.notice;
  assert.match(version, /^[0-9a-f]{12}$/);
  const versionAfter = async (change: object): Promise<string> => (await save(change)).body.notice.version;
  for (const change of [{ enabled: false }, { enabled: true }, { level: "important" }, { display: "dialog" }, { audience: "members" }, { expiresAt: inAnHour() }, { title: "标题", content: "内容" }, { content: "\r\n内容\u0000 \r\n" }, {}]) {
    assert.equal(await versionAfter(change), version, JSON.stringify(change));
  }
  const second = await versionAfter({ content: "新的内容" });
  const third = await versionAfter({ title: "" });
  const back = await versionAfter({ title: "标题", content: "内容" });
  assert.equal(new Set([version, second, third, back]).size, 4); // 改回原来的文字也是新的一版
});

test("the text is cleaned, and mistakes are explained", async () => {
  const { notice } = (await save({ enabled: true, title: " 第一行\r\n第二行\t\u0007 ", content: "\n\n一\u0000\u001b[31m\r\n\r\n二\u202e  \r三\u2028四👨‍👩‍👧\n" })).body;
  assert.deepEqual([notice.title, notice.content], ["第一行 第二行", "一[31m\n\n二\n三\n四👨‍👩‍👧"]);
  // 按看到的字数算，表情不会算成两个
  assert.equal((await save({ title: "🎉".repeat(60), content: "字".repeat(2000) })).status, 200);
  const cases: Array<[unknown, RegExp]> = [
    [{ title: "字".repeat(61) }, /^公告标题最多 60 字$/],
    [{ content: "字".repeat(2001) }, /^公告内容最多 2000 字$/],
    [{ content: "" }, /请先填写公告内容/],
    [{ content: " \n\u0000\u200b\t" }, /请先填写公告内容/],
    [{ content: 5 }, /^公告内容必须是文字$/],
    [{ level: "urgent" }, /请选择公告的级别/],
    [{ display: "popup" }, /请选择公告的展示方式/],
    [{ audience: "nobody" }, /请选择谁能看到公告/],
    [{ expiresAt: "明天" }, /到期时间的格式不正确/],
    [{ expiresAt: "2027-02-30T00:00:00Z" }, /到期时间的格式不正确/],
    [{ expiresAt: "2020-01-01T00:00:00Z" }, /到期时间已经过了/],
    [{ enabled: "yes" }, /只能是开或关/],
  ];
  const before = db.getAppSetting("site_notice");
  for (const [change, reason] of cases) {
    const { body, status } = await save(change);
    assert.equal(status, 400, JSON.stringify(change));
    assert.match(body.error, reason);
  }
  assert.equal((await save({ version: "mine" })).status, 400); // 版本由服务端决定
  assert.equal(db.getAppSetting("site_notice"), before);
  // 其他时区的写法换成同一种
  assert.equal((await save({ expiresAt: "2099-01-01T08:00:00+08:00" })).body.notice.expiresAt, "2099-01-01T00:00:00.000Z");
});

test("the log says who changed what, not the words", async () => {
  await save({ enabled: true, title: "保密的标题", content: "保密的内容" });
  await save({ enabled: true });
  const lines = outputs.filter((line) => line.startsWith("site notice changed"));
  assert.equal(lines.length, 1); // 没有变化就不记
  assert.match(lines[0], /^site notice changed by admin@example\.test at \d{4}-\d\d-\d\dT[\d:.]+Z: enabled, title, content \(now on, version [0-9a-f]{12}\)$/);
});

test("a damaged record means no notice, not a broken site", async () => {
  for (const damaged of ["", "{", "null", "[]", JSON.stringify({ enabled: true, content: 5 }), JSON.stringify({ enabled: true, title: "", content: "x", level: "normal", display: "bar", audience: "all", expiresAt: "soon", version: "1" })]) {
    db.setAppSetting("site_notice", damaged);
    assert.equal(await visible(), null, damaged);
  }
  assert.equal((await save({ enabled: true, content: "重新写" })).status, 200);
  assert.equal((await visible())?.content, "重新写");
});

test("the site name is checked with a reason, and used everywhere", async () => {
  const settings = (body: object): Promise<{ status: number; body: { error: string; settings: { siteTitle: string; siteSubtitle: string } } }> => send(adminSettingsRoute.PUT, admin, { method: "PUT", body });
  const saved = await settings({ siteTitle: "  我的\r\n小站\u0000 ", siteSubtitle: "一句话介绍" });
  assert.deepEqual([saved.body.settings.siteTitle, saved.body.settings.siteSubtitle], ["我的 小站", "一句话介绍"]);
  const cases: Array<[object, string]> = [
    [{ siteTitle: "" }, "请填写站点标题"],
    [{ siteTitle: " \n " }, "请填写站点标题"],
    [{ siteTitle: "字".repeat(81) }, "站点标题最多 80 个字"],
    [{ siteSubtitle: "" }, "请填写站点副标题"],
    [{ siteSubtitle: "字".repeat(121) }, "站点副标题最多 120 个字"],
    [{ creditUnit: " " }, "请填写积分名称"],
    [{ usdCnyRate: 0 }, "美元兑人民币汇率需要在 0.1 到 1000 之间"],
    [{ priceMarkup: 101 }, "加价倍数需要在 0.1 到 100 之间"],
    [{ imageRetentionDays: 1.5 }, "图片自动删除天数需要是 0 到 3650 的整数"],
  ];
  for (const [change, reason] of cases) {
    const { body, status } = await settings(change);
    assert.deepEqual([status, body.error], [400, reason]);
  }
  const { body } = await send(siteRoute.GET, null, { method: "GET" });
  assert.deepEqual([body.settings.siteTitle, body.settings.siteSubtitle], ["我的 小站", "一句话介绍"]);
});
