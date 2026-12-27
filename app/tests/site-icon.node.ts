// 站点图标：上传和恢复默认的接口、不用登录的图标地址，以及站点设置里给出的内容。
import { StatementSync } from "node:sqlite";
import path from "node:path";
import { test } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import * as adminRoute from "../app/api/admin/site-icon/route";
import * as iconRoute from "../app/api/site-icon/route";
import * as siteRoute from "../app/api/site-settings/route";
import * as faviconRoute from "../app/favicon.ico/route";
import { createUserSession, sessionCookieName } from "../lib/auth";
import { appConfig } from "../lib/config";
import * as db from "../lib/db";
import { siteIconLimits } from "../lib/site-icon-types";
import type { SiteIcon } from "../lib/site-icon-types";
import { addUser, admin, outputs, send } from "./fixtures/mail-harness";

const pngHeader = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const image = (header: number[], tail: string, size = 64): Uint8Array<ArrayBuffer> => {
  const bytes = new Uint8Array(size).fill(7);
  bytes.set(header);
  bytes.set(new TextEncoder().encode(tail), header.length);
  return bytes;
};
const png = (name: string, size?: number) => image(pngHeader, name, size);
const jpeg = image([0xff, 0xd8, 0xff], "jpeg");
const webp = image([...new TextEncoder().encode("RIFF"), 1, 2, 3, 4], "WEBPVP8 ");
const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
const html = "<!doctype html><script>alert(1)</script>";

interface Reply { status: number; body: { icon: SiteIcon; error: string; code?: string } }

async function put(body: BodyInit, userId: string | null = admin, headers: Record<string, string> = {}): Promise<Reply> {
  const cookie = userId ? { cookie: `${sessionCookieName()}=${createUserSession(userId).token}` } : {};
  const response = await adminRoute.PUT(new NextRequest("https://site.example/api/admin/site-icon", { method: "PUT", headers: { ...cookie, ...headers }, body, duplex: "half" } as never));
  return { status: response.status, body: await response.json() };
}
function form(...files: Array<[BlobPart, string]>): FormData {
  const data = new FormData();
  files.forEach(([content, type], index) => data.append("icon", new File([content], `icon-${index}`, { type })));
  return data;
}
const upload = (content: BlobPart, type: string, userId?: string | null): Promise<Reply> => put(form([content, type]), userId);
const reset = (userId: string | null = admin): Promise<Reply> => send(adminRoute.DELETE, userId, { method: "DELETE" });

async function read(response: Response) {
  const header = (name: string) => response.headers.get(name);
  return {
    status: response.status,
    type: header("content-type"),
    cache: header("cache-control"),
    guards: [header("x-content-type-options"), header("content-security-policy")],
    bytes: new Uint8Array(await response.arrayBuffer()),
  };
}
/** 和浏览器一样，没有登录，按给出的地址去取 */
const open = (url = "/api/site-icon") => read(iconRoute.GET(new NextRequest(`https://site.example${url}`)));
const favicon = () => read(faviconRoute.GET());
const publicIcon = async (): Promise<SiteIcon> => (await send(siteRoute.GET, null, { method: "GET" })).body.settings.siteIcon;

const forever = "public, max-age=31536000, immutable";
const briefly = "public, max-age=300";
const guards = ["nosniff", "default-src 'none'"];

test("a site without its own icon has the built-in one, also for someone who has not signed in", async () => {
  const icon = await publicIcon();
  assert.equal(icon.custom, false);
  assert.match(icon.url, /^\/api\/site-icon\?v=[0-9a-f]{16}$/);
  const shown = await open(icon.url);
  assert.deepEqual([shown.status, shown.type, shown.cache, shown.guards], [200, "image/svg+xml", forever, guards]);
  assert.match(new TextDecoder().decode(shown.bytes), /^<svg [^>]*viewBox="0 0 24 24">.*<\/svg>$/);
  assert.deepEqual(await favicon(), { ...shown, cache: briefly });
});

test("only an admin may change it", async () => {
  const member = addUser("member");
  for (const [who, status] of [[member, 403], [null, 401]] as const) {
    assert.equal((await upload(png("a"), "image/png", who)).status, status);
    assert.equal((await reset(who)).status, status);
  }
  // 别的网站借管理员的登录发来的请求
  assert.equal((await put(form([png("a"), "image/png"]), admin, { origin: "https://other-site.example", "sec-fetch-site": "cross-site" })).status, 403);
  assert.deepEqual([db.getAppSetting("site_icon"), db.getAppSetting("site_icon_data")], [null, null]);
  assert.equal((await publicIcon()).custom, false);
});

test("what was uploaded comes back unchanged, with the type found in the file", async () => {
  const before = await publicIcon();
  for (const [bytes, type] of [[png("a"), "image/png"], [jpeg, "image/jpeg"], [webp, "image/webp"]] as const) {
    const { body, status } = await upload(bytes, type);
    assert.equal(status, 200, body.error);
    assert.equal(body.icon.custom, true);
    assert.notEqual(body.icon.url, before.url);
    assert.deepEqual(await publicIcon(), body.icon);
    assert.deepEqual(db.getPublicSiteSettings().siteIcon, body.icon);
    assert.deepEqual(await open(body.icon.url), { status: 200, type, cache: forever, guards, bytes });
    assert.deepEqual(await favicon(), { status: 200, type, cache: briefly, guards, bytes });
  }
});

test("the address follows the content, and only the current one may be kept for long", async () => {
  const first = (await upload(png("first"), "image/png")).body.icon.url;
  const second = (await upload(png("second"), "image/png")).body.icon.url;
  assert.notEqual(first, second);
  // 旧的、乱写的和没有版本号的地址，拿到的都是现在的图标，不能长期缓存
  for (const url of [first, "/api/site-icon", "/api/site-icon?v=", "/api/site-icon?v=0000000000000000"]) {
    const { bytes, cache } = await open(url);
    assert.deepEqual({ url, cache, bytes }, { url, cache: briefly, bytes: png("second") });
  }
  assert.equal((await open(second)).cache, forever);
  // 换回原来的图，就是原来的地址
  assert.equal((await upload(png("first"), "image/png")).body.icon.url, first);
});

test("anything that is not a PNG, JPEG or WebP is refused, whatever it claims to be", async () => {
  const kept = (await upload(png("kept"), "image/png")).body.icon;
  const gif = new TextEncoder().encode("GIF89a\u0001\u0000\u0001\u0000");
  const ico = new Uint8Array([0, 0, 1, 0, 1, 0, 16, 16]);
  const cases: Array<[BlobPart, string, RegExp]> = [
    [svg, "image/svg+xml", /只支持 PNG、JPG、WebP/],
    [svg, "image/png", /只支持 PNG、JPG、WebP/],
    [html, "image/png", /只支持 PNG、JPG、WebP/],
    [html, "text/html", /只支持 PNG、JPG、WebP/],
    [gif, "image/gif", /只支持 PNG、JPG、WebP/],
    [gif, "image/png", /只支持 PNG、JPG、WebP/],
    [ico, "image/x-icon", /只支持 PNG、JPG、WebP/],
    [png("a").slice(0, 4), "image/png", /只支持 PNG、JPG、WebP/],
    [png("a"), "image/jpeg", /格式和内容对不上.*PNG、JPG、WebP/],
    [jpeg, "image/png", /格式和内容对不上.*PNG、JPG、WebP/],
    [png("a"), "text/html", /格式和内容对不上.*PNG、JPG、WebP/],
    [png("a"), "", /格式和内容对不上.*PNG、JPG、WebP/],
    ["", "image/png", /文件是空的/],
  ];
  for (const [content, type, reason] of cases) {
    const { body, status } = await upload(content, type);
    assert.equal(status, 400, `${type} ${String(content).slice(0, 20)}`);
    assert.match(body.error, reason);
  }
  assert.deepEqual(await publicIcon(), kept);
  assert.deepEqual((await open(kept.url)).bytes, png("kept"));
});

test("one file at a time, and no larger than the limit", async () => {
  const text = new FormData();
  text.append("icon", "not a file");
  for (const body of [new FormData(), text, "{}"]) {
    assert.deepEqual(await put(body), { status: 400, body: { error: "请选择要上传的图标图片" } });
  }
  const two = await put(form([png("a"), "image/png"], [png("b"), "image/png"]));
  assert.deepEqual([two.status, two.body.error], [400, "每次只能上传一张图标"]);

  const refused = { status: 413, body: { error: "图标文件过大，不能超过 1 MB" } };
  assert.deepEqual(await upload(png("big", siteIconLimits.bytes + 1), "image/png"), refused); // 只多一个字节
  assert.deepEqual(await upload(png("huge", siteIconLimits.bytes * 3), "image/png"), refused); // 不等读完就拒绝
  assert.equal((await publicIcon()).custom, false);

  const largest = png("largest", siteIconLimits.bytes);
  const { body, status } = await upload(largest, "image/png");
  assert.equal(status, 200, body.error);
  assert.deepEqual((await open(body.icon.url)).bytes, largest);
});

test("resetting removes the picture and brings the built-in icon back", async () => {
  const original = await publicIcon();
  const custom = (await upload(png("a"), "image/png")).body.icon;
  const { body, status } = await reset();
  assert.deepEqual([status, body.icon], [200, original]);
  assert.deepEqual([db.getAppSetting("site_icon"), db.getAppSetting("site_icon_data")], [null, null]);
  assert.deepEqual(await publicIcon(), original);
  assert.deepEqual([(await open(custom.url)).type, (await open(custom.url)).cache], ["image/svg+xml", briefly]);
  assert.equal((await reset()).status, 200); // 已经是默认的，再点一次也没关系
  const lines = outputs.filter((line) => line.startsWith("site icon"));
  assert.equal(lines.length, 2); // 没有变化就不记
  assert.match(lines[0], /^site icon changed by admin@example\.test at \S+Z: image\/png, 64 bytes, version [0-9a-f]{16}$/);
  assert.match(lines[1], /^site icon reset to the default by admin@example\.test at \S+Z$/);
});

test("the settings never read the picture itself", async (t) => {
  const { icon } = (await upload(png("a"), "image/png")).body;
  const get = t.mock.method(StatementSync.prototype, "get");
  assert.deepEqual(db.getPublicSiteSettings().siteIcon, icon);
  const asked = get.mock.calls.flatMap((call) => call.arguments as unknown[]);
  assert.ok(asked.includes("site_icon") && !asked.includes("site_icon_data"), asked.join());
});

test("a damaged record means the built-in icon, not a broken site", async () => {
  const original = await publicIcon();
  const { icon } = (await upload(png("a"), "image/png")).body;
  const saved = db.getAppSetting("site_icon") ?? "";
  // 图片丢了或对不上：地址照旧，给出的是默认图标，而且不能按这个版本长期缓存
  for (const data of ["", "???", Buffer.from(png("another")).toString("base64")]) {
    db.setAppSetting("site_icon_data", data);
    const shown = await open(icon.url);
    assert.deepEqual([shown.status, shown.type, shown.cache], [200, "image/svg+xml", briefly], data);
  }
  db.setAppSetting("site_icon_data", Buffer.from(png("a")).toString("base64"));
  assert.equal((await open(icon.url)).cache, forever);
  // 说明损坏：当作没有上传过。类型不是那三种的也不认
  for (const damaged of ["", "{", "null", "[]", saved.replace("image/png", "text/html"), saved.replace(/"version":"[^"]*"/, '"version":"\\"><script>"')]) {
    db.setAppSetting("site_icon", damaged);
    assert.deepEqual(await publicIcon(), original, damaged);
    assert.equal((await open()).type, "image/svg+xml", damaged);
  }
  assert.equal((await upload(png("again"), "image/png")).status, 200);
  assert.deepEqual((await open()).bytes, png("again"));
});

test("when the database cannot be read, the error is not cached", async () => {
  const { databasePath } = appConfig;
  db.closeDb();
  appConfig.databasePath = path.join(databasePath, "not-a-folder", "app.db");
  const replies = [await open(), await favicon()];
  appConfig.databasePath = databasePath;
  for (const reply of replies) {
    assert.deepEqual([reply.status, reply.cache], [500, "no-store"]);
    assert.ok(!/not-a-folder/.test(new TextDecoder().decode(reply.bytes)));
  }
});

test("a copy of the database has the icon in it", async () => {
  const { icon } = (await upload(png("a"), "image/png")).body;
  // 和 deploy/deploy.sh 切换版本之前留快照的办法相同
  const copy = path.join(path.dirname(appConfig.databasePath), "copy.db");
  db.getDb().exec(`VACUUM INTO '${copy.replaceAll("\\", "/")}'`);
  await reset();
  db.closeDb();
  appConfig.databasePath = copy;
  assert.deepEqual(await publicIcon(), icon);
  assert.deepEqual((await open(icon.url)).bytes, png("a"));
});
