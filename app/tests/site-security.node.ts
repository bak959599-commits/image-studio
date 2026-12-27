// 请求来源、会话 Cookie、登录限频、请求体大小和渠道密钥。这些检查对每个写接口都生效，因此同时确认正常操作不受影响。
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import * as rechargeSettingsRoute from "../app/api/admin/recharge/settings/route";
import * as adminSettingsRoute from "../app/api/admin/settings/route";
import * as usersRoute from "../app/api/admin/users/route";
import * as loginRoute from "../app/api/auth/login/route";
import * as logoutOthersRoute from "../app/api/auth/logout-others/route";
import * as logoutRoute from "../app/api/auth/logout/route";
import * as meRoute from "../app/api/auth/me/route";
import * as registerRoute from "../app/api/auth/register/route";
import * as canvasRoute from "../app/api/canvas-project/route";
import * as tasksRoute from "../app/api/generation-tasks/route";
import * as notifyRoute from "../app/api/pay/notify/route";
import * as sourceImagesRoute from "../app/api/source-images/route";
import { checkPassword, createUserSession, hashPassword, sessionCookieName } from "../lib/auth";
import { appConfig } from "../lib/config";
import * as db from "../lib/db";
import { runMaintenance } from "../lib/maintenance";
import { insertAdminChange } from "../lib/admin-log";
import { accountLoginLimits, clientIpFromRequest, takeRateLimit } from "../lib/rate-limit";

const site = "https://img.shop.test";
const password = "test-only-password";
const passwordHash = hashPassword(password);
const defaults = { ...appConfig };
const secureBefore = process.env.SESSION_COOKIE_SECURE;
let workspace = "";
let admin = "";
let member = "";
let nextAddress = 0;

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "image-studio-security-test-"));
  Object.assign(appConfig, defaults, {
    databasePath: path.join(workspace, "app.db"), imageStorageDir: path.join(workspace, "images"), appBaseUrl: site, trustedProxyIpHeader: "CF-Connecting-IP", imageApiBaseUrl: "", imageApiKey: "",
  });
  delete process.env.SESSION_COOKIE_SECURE;
  [admin, member] = [addUser("admin", "admin"), addUser("member", "member")];
});

afterEach(() => {
  db.closeDb();
  Object.assign(appConfig, defaults);
  if (secureBefore === undefined) delete process.env.SESSION_COOKIE_SECURE;
  else process.env.SESSION_COOKIE_SECURE = secureBefore;
  rmSync(workspace, { force: true, recursive: true });
});

const addUser = (name: string, role: "admin" | "member") =>
  db.createUser({ email: `${name}@example.test`, name, passwordHash, role, groupId: null, monthlyQuota: null }).id;
const cookieFor = (userId: string) => `${sessionCookieName()}=${createUserSession(userId).token}`;
/** 登录按来源限频，测试之间互不影响 */
const freshAddress = () => `198.51.${(nextAddress += 1) >> 8}.${nextAddress & 255}`;

type Handler = (request: NextRequest, context: { params: Promise<never> }) => Promise<Response> | Response;
interface Options { method?: string; cookie?: string; headers?: Record<string, string>; body?: BodyInit | object; ip?: string }

async function send(handler: unknown, { body, cookie, headers = {}, ip = freshAddress(), method = "POST" }: Options = {}) {
  const raw = body === undefined || typeof body === "string" || body instanceof FormData || body instanceof ReadableStream ? (body as BodyInit | undefined) : JSON.stringify(body);
  const request = new NextRequest(`${site}/`, {
    method,
    headers: { host: "img.shop.test", "cf-connecting-ip": ip, ...(cookie ? { cookie } : {}), ...headers },
    ...(raw === undefined ? {} : { body: raw, duplex: "half" } as object),
  });
  const response = await (handler as Handler)(request, { params: Promise.resolve({ id: "x", orderNo: "x" } as never) });
  const text = await response.text();
  return { status: response.status, body: text.startsWith("{") ? JSON.parse(text) : text, cookie: response.headers.get("set-cookie") };
}

const login = (extra: Options = {}, email = "member@example.test", value = password) => send(loginRoute.POST, { body: { email, password: value }, ...extra });

// ---- 请求来源 ----

const foreign: Array<Record<string, string>> = [
  { origin: "https://evil.example", "sec-fetch-site": "cross-site" },
  { origin: "https://api.shop.test", "sec-fetch-site": "same-site" }, // 同一注册域名下的其他子站
  { origin: "null" },
  { origin: "http://img.shop.test" }, // 明文的同名站点可以被中间人伪造
  { origin: "https://img.shop.test.evil.example" },
  { "sec-fetch-site": "cross-site" },
  { "sec-fetch-site": "same-site" },
];
const own: Array<Record<string, string>> = [{ origin: site, "sec-fetch-site": "same-origin" }, { origin: site }, { "sec-fetch-site": "same-origin" }, { "sec-fetch-site": "none" }, {}];

test("another site can neither log a visitor in, nor act with an admin's cookie", async () => {
  for (const headers of foreign) {
    const text = { ...headers, "content-type": "text/plain" };
    const forged = await login({ headers: text });
    assert.deepEqual([forged.status, forged.cookie], [403, null], JSON.stringify(headers));
    assert.equal((await send(registerRoute.POST, { headers: text, body: { email: "evil@example.test", name: "x", password } })).status, 403);
    assert.equal((await send(logoutRoute.POST, { headers: text, cookie: cookieFor(member) })).status, 403);
    assert.equal((await send(usersRoute.POST, { headers: text, cookie: cookieFor(admin), body: { email: "evil@example.test", name: "x", password, role: "member" } })).status, 403);
  }
  assert.equal(db.countUsers(), 2);
  for (const headers of own) {
    assert.equal((await login({ headers })).status, 200, JSON.stringify(headers));
    assert.equal((await send(logoutRoute.POST, { headers, cookie: cookieFor(member) })).status, 200);
  }
  // 读取不检查来源；平台的通知来自别处，也不检查
  assert.equal((await send(meRoute.GET, { method: "GET", headers: foreign[0], cookie: cookieFor(member) })).body.user.email, "member@example.test");
  assert.deepEqual([(await send(notifyRoute.POST, { headers: foreign[0], body: "" })).status, (await send(notifyRoute.GET, { method: "GET", headers: foreign[0] })).status], [400, 400]);
});

/** 与上面静态引入的共用同一份模块，也就是同一个配置和数据库 */
const load = createRequire(__filename);

function routeFiles(folder = path.join(__dirname, "../app/api")): string[] {
  return readdirSync(folder, { withFileTypes: true }).flatMap((entry) => (entry.isDirectory() ? routeFiles(path.join(folder, entry.name)) : entry.name === "route.ts" ? [path.join(folder, entry.name)] : []));
}

test("every write endpoint refuses other sites, and every JSON body has a size limit", async () => {
  const checked: string[] = [];
  for (const file of routeFiles()) {
    const name = path.relative(path.join(__dirname, "../app/api"), file).replaceAll("\\", "/");
    const source = readFileSync(file, "utf8");
    assert.ok(!/request\.(json|text|formData|arrayBuffer|blob)\(\)/.test(source), `${name} 没有用 readJson 或 readBodyWithLimit 读取请求体`);
    const route = load(file) as Record<string, unknown>;
    for (const method of ["POST", "PUT", "PATCH", "DELETE"].filter((item) => route[item])) {
      if (name === "pay/notify/route.ts") continue;
      if (name.startsWith("open/")) {
        // 开放接口给脚本调用，不检查来源；但只认请求头里的密钥，浏览器带来的登录状态不起作用
        const refused = await send(route[method], { method, headers: foreign[1], cookie: cookieFor(admin), body: {} });
        assert.deepEqual([refused.status, refused.body.code], [401, "invalid_api_key"], `${method} ${name}`);
        continue;
      }
      const { body, status } = await send(route[method], { method, headers: foreign[1], cookie: cookieFor(admin), ...(method === "DELETE" ? {} : { body: {} }) });
      assert.deepEqual([status, /不是从本站页面发出/.test(body.error)], [403, true], `${method} ${name}`);
      checked.push(`${method} ${name}`);
    }
  }
  assert.ok(checked.length >= 52, String(checked.length));
});

test("without a site address, or on the machine itself, the browser's own Host decides", async () => {
  const status = async (origin: string, host: string) => (await login({ headers: { origin, host } })).status;
  // 经 SSH 隧道在本机打开
  assert.equal(await status("http://127.0.0.1:3000", "127.0.0.1:3000"), 200);
  assert.equal(await status("http://localhost:3001", "127.0.0.1:3000"), 403);
  assert.equal(await status("https://evil.example", "evil.example"), 403);
  appConfig.appBaseUrl = "";
  assert.equal(await status("http://192.168.1.5:3000", "192.168.1.5:3000"), 200);
  assert.equal(await status("https://evil.example", "192.168.1.5:3000"), 403);
  // 反向代理改写了 Host：以浏览器自己的判断为准
  const proxied = (fetchSite: string) => login({ headers: { origin: "https://studio.example", host: "app:3000", "sec-fetch-site": fetchSite } });
  assert.deepEqual([(await proxied("same-origin")).status, (await proxied("cross-site")).status], [200, 403]);
});

test("a wrong site address does not lock everyone out, and the log says what to fix", async () => {
  const lines: string[] = [];
  const { warn } = console;
  console.warn = (...parts: unknown[]) => void lines.push(parts.join(" "));
  try {
    for (const wrong of ["http://img.shop.test", "https://www.img.shop.test", "https://img.shop.test.", "img.shop.test:443", "http://app:3000", "https://a.test,https://b.test"]) {
      appConfig.appBaseUrl = wrong;
      const status = async (fetchSite: string | null, origin = site) => (await login({ headers: { origin, ...(fetchSite ? { "sec-fetch-site": fetchSite } : {}) } })).status;
      assert.equal(await status("same-origin"), 200, wrong);
      for (const [fetchSite, origin] of [["cross-site", "https://evil.example"], ["same-site", "https://api.shop.test"], [null, "https://evil.example"], [null, "null"]] as const) {
        assert.equal(await status(fetchSite, origin), 403, `${wrong} ${fetchSite} ${origin}`);
      }
      // 不发送 Sec-Fetch-Site 的旧浏览器仍然依赖站点地址
      assert.equal(await status(null), 403, wrong);
    }
  } finally {
    console.warn = warn;
  }
  assert.equal(lines.length <= 1, true, "每 10 分钟最多一行，别的网站发来的不算");
  // 前面的测试可能已经写过这一行，因此内容单独核对：拨到 10 分钟之后
  const { now } = Date;
  Date.now = () => now() + 700_000;
  console.warn = (...parts: unknown[]) => void lines.push(parts.join(" "));
  try {
    const before = lines.length;
    await login({ headers: { origin: "https://evil.example" } });
    assert.equal(lines.length, before, "别的网站发来的不写日志");
    await login({ headers: { origin: site } });
    await login({ headers: { origin: site } });
    assert.equal(lines.length, before + 1);
  } finally {
    console.warn = warn;
    Date.now = now;
  }
  assert.match(lines.at(-1) ?? "", /APP_BASE_URL is https:\/\/a\.test,https:\/\/b\.test, but the browser opened https:\/\/img\.shop\.test\. Check APP_BASE_URL/);
});

// ---- 会话 Cookie ----

test("over https the cookie cannot be planted by another subdomain, over http the name is unchanged", async () => {
  assert.match((await login()).cookie ?? "", /^image_gen_session=/);
  process.env.SESSION_COOKIE_SECURE = "true";
  const cookie = (await login()).cookie ?? "";
  assert.match(cookie, /^__Host-image_gen_session=[^;]+; Path=\/;/);
  assert.ok(/; Secure/.test(cookie) && /; HttpOnly/i.test(cookie) && /SameSite=lax/i.test(cookie) && !/Domain/i.test(cookie), cookie);
  const me = async (value: string) => (await send(meRoute.GET, { method: "GET", cookie: value })).body.user?.email ?? null;
  const mine = cookie.split(";")[0];
  assert.equal(await me(mine), "member@example.test");
  // 子站写入的同名（旧名称）Cookie 不起作用，单独出现也不算登录
  const planted = `image_gen_session=${createUserSession(admin).token}`;
  assert.deepEqual([await me(`${mine}; ${planted}`), await me(planted)], ["member@example.test", null]);
  const out = await send(logoutRoute.POST, { cookie: mine });
  assert.match(out.cookie ?? "", /^__Host-image_gen_session=; Path=\/;.*(Max-Age=0|1970)/i);
  assert.equal(await me(mine), null);
});

// ---- 登录 ----

test("addresses are grouped the way people own them", () => {
  const from = (ip: string) => clientIpFromRequest({ headers: new Headers({ "cf-connecting-ip": ip }) });
  for (const ip of ["2001:db8:1:2::1", "2001:0DB8:0001:0002:ffff:ffff:ffff:ffff", "2001:db8:1:2:0:0:0:9%eth0"]) assert.equal(from(ip), "2001:db8:1:2::/64", ip);
  for (const ip of ["::ffff:203.0.113.9", "::FFFF:cb00:7109", "203.0.113.9"]) assert.equal(from(ip), "203.0.113.9", ip);
  assert.deepEqual([from("2001:db8:1:3::1"), from("::1"), from("not-an-ip")], ["2001:db8:1:3::/64", "0:0:0:0::/64", "not-an-ip"]);
});

test("moving around inside one IPv6 network gives no extra guesses, and others are unaffected", async () => {
  const results: number[] = [];
  for (let index = 0; index < 18; index += 1) results.push((await login({ ip: `2001:db8:1:2::${index + 1}` }, "admin@example.test", "wrong")).status);
  assert.deepEqual([results.filter((status) => status === 401).length, results.at(-1)], [10, 429]);
  assert.equal((await login({ ip: "2001:db8:1:2::ffff" }, "admin@example.test")).status, 429);
  assert.equal((await login({ ip: "2001:db8:1:9::1" }, "admin@example.test")).status, 200);
  // 注册同样按 /64 计
  const codes: number[] = [];
  for (let index = 0; index < 14; index += 1) {
    codes.push((await send(registerRoute.POST, { ip: `2001:db8:7:7::${index + 1}`, body: { email: `n${index}@example.test`, name: "n", password } })).status);
  }
  assert.ok(codes.slice(appConfig.registerRateLimitPerHour).every((status) => status === 429), codes.join());
});

test("guesses sent at the same moment are counted before they are checked", async () => {
  const ip = freshAddress();
  const together = await Promise.all([
    ...Array.from({ length: 14 }, () => login({ ip }, "admin@example.test", "wrong")),
    login({ ip }, "admin@example.test"), // 第 15 个是正确的密码
  ]);
  const statuses = together.map(({ status }) => status);
  assert.deepEqual([statuses.filter((status) => status === 401).length, statuses.filter((status) => status === 429).length], [10, 5]);
});

test("even correct logins are limited per source, and do not stall the site", async () => {
  const ip = freshAddress();
  // 数主线程在这期间空出来多少次：等待线程池时会有成千上万次，占着主线程计算时只有寥寥几次。不看耗时，与机器快慢无关
  let turns = 0;
  let running = true;
  const turn = () => {
    turns += 1;
    if (running) setImmediate(turn);
  };
  setImmediate(turn);
  const results = await Promise.all(Array.from({ length: 25 }, () => login({ ip })));
  running = false;
  // 失败次数在校验之前占用，因此同时发来的正确登录最多同时进行 10 个；其余的稍后重试即可
  assert.ok(results.filter(({ status }) => status === 200).length >= 10);
  assert.ok(turns > 500, `主线程只空出来 ${turns} 次`);
  for (let index = 0; index < 5; index += 1) await login({ ip });
  const { body, status } = await login({ ip });
  assert.deepEqual([status, /登录过于频繁/.test(body.error)], [429, true]);
  assert.equal((await login()).status, 200, "其他来源不受影响");
});

test("the queue for checking passwords is bounded, and being turned away costs no attempts", async () => {
  const busy = Promise.all(Array.from({ length: 42 }, () => checkPassword(password, passwordHash)));
  const ip = freshAddress();
  const turnedAway = await Promise.all(Array.from({ length: 12 }, () => login({ ip }, "admin@example.test")));
  assert.ok(turnedAway.every(({ status }) => status === 429));
  assert.ok((await busy).every(Boolean));
  assert.equal((await login({ ip }, "admin@example.test")).status, 200);
});

test("guessing one account from many places gets slower and is reported, and the owner can still log in", async () => {
  const guess = () => login({}, "admin@example.test", "wrong"); // 每次都换来源
  for (let index = 0; index < 30; index += 1) assert.equal((await guess()).status, 401);
  const timed = async (run: () => Promise<{ status: number }>) => {
    const startedAt = performance.now();
    return [(await run()).status, performance.now() - startedAt] as const;
  };
  const [[firstStatus, first], [secondStatus, second]] = [await timed(guess), await timed(guess)];
  assert.deepEqual([firstStatus, secondStatus], [401, 401]);
  assert.ok(first >= 490 && second >= 990 && second < 2_500, `${first.toFixed()} ${second.toFixed()}`);
  // 正确的密码同样要等，否则不等答复就能判断；没有被挤满时仍能登录
  const [status, waited] = await timed(() => login({}, "admin@example.test"));
  assert.ok(status === 200 && waited >= 1_490, `${status} ${waited.toFixed()}`);
  assert.equal((await login()).status, 200, "其他账号照常");
  const { settings } = (await send(rechargeSettingsRoute.GET, { method: "GET", cookie: cookieFor(admin) })).body;
  assert.deepEqual(settings.securityAlerts.map(({ email, kind }: { email: string; kind: string }) => [kind, email]), [["login_failures", "admin@example.test"]]);
});

const fillQueue = () => Promise.all(Array.from({ length: 42 }, () => checkPassword(password, passwordHash)));
const newUser = (role: string, extra: object = {}) => ({ email: `${role}-new@example.test`, name: "n", password, role, groupId: null, monthlyQuota: null, ...extra });

test("logins and registrations cannot crowd out an admin confirming a password", async () => {
  let publicDone = 0;
  const busy = Array.from({ length: 42 }, () => checkPassword(password, passwordHash).then(() => void (publicDone += 1)));
  // 新建普通成员不需要密码，不能借它占用管理员的队
  assert.equal((await send(usersRoute.POST, { cookie: cookieFor(admin), body: newUser("member") })).status, 429);
  // 普通成员确认自己的密码也走公共的队
  assert.equal((await send(logoutOthersRoute.POST, { cookie: cookieFor(member), body: { currentPassword: password } })).status, 429);
  const created = await send(usersRoute.POST, { cookie: cookieFor(admin), body: newUser("admin", { currentPassword: password }) });
  assert.equal(created.status, 201, created.body.error);
  assert.ok(publicDone < 20, `前面已经算完 ${publicDone} 个登录`);
  await Promise.all(busy);
});

test("one member cannot fill the queue by ending other logins with the right password over and over", async () => {
  const ip = freshAddress();
  let cookie = cookieFor(member);
  const statuses: number[] = [];
  for (let index = 0; index < 25; index += 1) {
    const reply = await send(logoutOthersRoute.POST, { cookie, ip, body: { currentPassword: password } });
    statuses.push(reply.status);
    cookie = reply.cookie?.split(";")[0] ?? cookie;
  }
  assert.deepEqual([statuses.filter((status) => status === 200).length, statuses.at(-1)], [20, 429]);
  assert.equal((await send(logoutOthersRoute.POST, { cookie: cookieFor(admin), ip, body: { currentPassword: password } })).status, 429, "换一个账号也一样");
  assert.equal((await login({ ip })).status, 429, "与登录合计");
  assert.equal((await login()).status, 200, "其他来源不受影响");
  assert.equal((await send(usersRoute.POST, { cookie: cookieFor(admin), ip, body: newUser("admin", { currentPassword: password }) })).status, 201, "管理员的其他确认不受影响");
});

test("a stolen admin login cannot crowd out logins by creating members over and over", async () => {
  const stolen = cookieFor(admin);
  const create = (index: number, cookie = stolen) => send(usersRoute.POST, { cookie, body: newUser("member", { email: `flood${index}@example.test` }) });
  const flood = Array.from({ length: 60 }, (_, index) => create(index)); // 每次都换来源，因此按来源限频也拦不住
  assert.equal((await Promise.race(flood)).status, 429); // 最先得到答复的是被拒绝的，此时能排上的都已经排上
  assert.equal((await login({}, "admin@example.test")).status, 200, "站长从别处仍能登录");
  const statuses = (await Promise.all(flood)).map(({ status }) => status);
  assert.deepEqual([statuses.filter((status) => status === 201).length, statuses.filter((status) => status === 429).length], [20, 40]);
  assert.equal((await create(60, cookieFor(admin))).status, 201, "同一管理员的其他登录不受影响");
});

test("creating admins counts towards the same limit, before the password is even checked", async () => {
  const cookie = cookieFor(admin);
  const create = (index: number, role: string, currentPassword: string) => send(usersRoute.POST, { cookie, body: newUser(role, { email: `mixed${index}@example.test`, currentPassword }) });
  for (let index = 0; index < 20; index += 1) assert.equal((await create(index, index % 2 ? "admin" : "member", password)).status, 201);
  const { body, status } = await create(20, "admin", "wrong");
  assert.deepEqual([status, /新建账号过于频繁/.test(body.error)], [429, true], "不算输错密码");
});

test("when both queues are busy they take turns, so neither waits for the other to empty", async () => {
  // 两个名额都占着时排进去的顺序：一条队很长，另一条只有一个
  for (const [long, single] of [["admin", "public"], ["public", "admin"]] as const) {
    const finished: string[] = [];
    const run = (lane: "admin" | "public") => checkPassword(password, passwordHash, lane).then(() => void finished.push(lane));
    const work = Array.from({ length: 30 }, () => run(long));
    work.push(run(single));
    await Promise.all(work);
    const position = finished.indexOf(single);
    assert.ok(position <= 4, `${single} 排在第 ${position + 1} 个`);
  }
});

test("a whole IPv6 /48 shares one allowance on top of the /64 ones", async () => {
  const from = (network: string, index: number) => ({ ip: `2001:db8:${network}:${index.toString(16)}::1` });
  const results: number[] = [];
  for (let index = 0; index < 40; index += 1) results.push((await login(from("48a", index), "admin@example.test", "wrong")).status);
  assert.deepEqual([results.filter((status) => status === 401).length, results.at(-1)], [30, 429], "同一个账号合计 30 次");
  assert.equal((await login(from("48b", 1), "admin@example.test")).status, 200, "本人从别处仍能登录");
  let accepted = 0;
  for (let index = 0; index < 70; index += 1) accepted += (await login(from("48c", index), `nobody${index}@example.test`)).status === 401 ? 1 : 0;
  assert.equal(accepted, 60, "登录每分钟合计 60 次");
  let registered = 0;
  for (let index = 0; index < 40; index += 1) registered += (await send(registerRoute.POST, { ...from("48d", index), body: { email: `m${index}@example.test`, name: "m", password } })).status === 201 ? 1 : 0;
  assert.equal(registered, 30, "注册每小时合计 30 次");
});

test("logging in successfully gives the attempts back, for the network as well", async () => {
  const from = (index: number) => ({ ip: `2001:db8:49a:${index.toString(16)}::1` });
  await withLoginDelay({ stepMs: 0, maxDelayMs: 0 }, async () => {
    for (let round = 0; round < 2; round += 1) {
      for (let index = 0; index < 29; index += 1) assert.equal((await later(round * 61_000, () => login(from(index), "member@example.test", "wrong"))).status, 401);
      assert.equal((await later(round * 61_000, () => login(from(40), "member@example.test"))).status, 200);
    }
  });
});

test("a limit that has just run out of time is lifted at once, and starts over", async () => {
  const ip = freshAddress();
  const wrong = () => login({ ip }, "nobody@example.test", "wrong");
  for (let index = 0; index < 10; index += 1) assert.equal((await wrong()).status, 401);
  assert.equal((await wrong()).status, 429);
  // 过期的记录每分钟才统一清理一次，因此先触发一次清理，再在下一次清理之前检查
  await later(15 * 60_000 - 1_000, () => login());
  await later(15 * 60_000 + 5_000, async () => {
    for (let index = 0; index < 10; index += 1) assert.equal((await wrong()).status, 401);
    assert.equal((await wrong()).status, 429, "重新计满 10 次");
  });
});

test("the per-minute limit applies again in every new minute, swept or not", async () => {
  const take = () => takeRateLimit("window-test", 3, 60_000);
  for (const minutes of [0, 1, 2, 3]) {
    // 每次都落在上一次清理之后不到一分钟的地方，过期的记录还没有清掉
    const taken = await later(minutes * 60_500, async () => [take(), take(), take(), take()]);
    assert.deepEqual(taken, [true, true, true, false], `第 ${minutes + 1} 分钟`);
    await later(minutes * 60_500 + 59_000, () => login());
  }
});

test("a registration turned away because the queue is full costs nothing", async () => {
  const ip = freshAddress();
  const signUp = () => send(registerRoute.POST, { ip, body: { email: "late@example.test", name: "l", password } });
  const busy = fillQueue();
  for (let index = 0; index < 12; index += 1) assert.match((await signUp()).body.error, /当前登录人数过多/);
  await busy;
  assert.equal((await signUp()).status, 201);
});

/** 同一账号失败很多次后每次登录要等的时间，测试次数限制时改短 */
async function withLoginDelay<T>(limits: { stepMs: number; maxDelayMs: number }, action: () => Promise<T>): Promise<T> {
  const before = { ...accountLoginLimits };
  Object.assign(accountLoginLimits, limits);
  try {
    return await action();
  } finally {
    Object.assign(accountLoginLimits, before);
  }
}

test("the guessing alert cannot be skipped by having some guesses turned away, and is written once an hour", async () => {
  await withLoginDelay({ stepMs: 40, maxDelayMs: 3_000 }, async () => {
    const guess = () => login({}, "admin@example.test", "wrong");
    const alerts = () => db.getDb().prepare("SELECT COUNT(*) AS n FROM admin_changes WHERE action = 'login_failures'").get()?.n;
    const busy = fillQueue();
    const statuses = (await Promise.all(Array.from({ length: 72 }, guess))).map(({ status }) => status);
    await busy;
    assert.ok(statuses.filter((status) => status === 429).length >= 30 && statuses.filter((status) => status === 401).length >= 30, statuses.join());
    assert.equal(alerts(), 1);
    for (let index = 0; index < 5; index += 1) await guess();
    assert.equal(alerts(), 1);
  });
});

test("wrong confirmations are remembered with the login itself, across restarts", async () => {
  let cookie = cookieFor(member);
  const wrong = () => send(logoutOthersRoute.POST, { cookie, body: { currentPassword: "wrong" } });
  const failures = () => db.getDb().prepare("SELECT confirm_failures AS n FROM sessions").all().map((row) => row.n);
  await wrong();
  await wrong();
  assert.deepEqual(failures(), [2]);
  db.closeDb(); // 相当于重启
  await wrong();
  assert.deepEqual(failures(), [3]);
  // 普通操作里输对密码后清零
  const adminCookie = cookieFor(admin);
  await send(usersRoute.POST, { cookie: adminCookie, body: newUser("admin", { currentPassword: "wrong" }) });
  assert.deepEqual(failures(), [3, 1]);
  await send(usersRoute.POST, { cookie: adminCookie, body: newUser("admin", { currentPassword: password }) });
  assert.deepEqual(failures(), [3, 0]);
  await send(logoutRoute.POST, { cookie });
  await send(logoutRoute.POST, { cookie: adminCookie });
  assert.deepEqual(failures(), [], "退出后没有残留");
  // 排队已满、没有校验成的不扣次数
  cookie = cookieFor(member);
  const busy = fillQueue();
  assert.equal((await wrong()).status, 429);
  assert.deepEqual(failures(), [0]);
  await busy;
});

test("a login that was taken over stays visible however many hourly alerts follow", async () => {
  const user = db.getUserById(admin)!;
  const at = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
  insertAdminChange(db.getDb(), { action: "password_exhausted", user, actor: user, now: at(100) });
  for (let hour = 0; hour < 99; hour += 1) insertAdminChange(db.getDb(), { action: "login_failures", user, actor: user, now: at(hour) });
  const { settings } = (await send(rechargeSettingsRoute.GET, { method: "GET", cookie: cookieFor(admin) })).body;
  assert.deepEqual(settings.securityAlerts.map(({ count, email, kind }: { count: number; email: string; kind: string }) => [kind, email, count]), [
    ["login_failures", "admin@example.test", 99], ["password_exhausted", "admin@example.test", 1],
  ]);
  assert.ok(settings.securityAlerts[0].at > at(1), "显示最近一次的时间");
});

test("an account disabled, or given a new password, while its login was being checked does not get in", async () => {
  const pending = login({}, "member@example.test");
  await new Promise((resolve) => setImmediate(resolve));
  db.updateUser(member, { status: "disabled" });
  assert.equal((await pending).status, 403);
  db.updateUser(member, { status: "active" });
  const second = login({}, "member@example.test");
  await new Promise((resolve) => setImmediate(resolve));
  db.setUserPassword(member, hashPassword("another-password"));
  assert.equal((await second).status, 401);
  assert.equal(db.getDb().prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n, 0);
});

test("two people registering as the first admin at the same moment: only one becomes admin", async () => {
  db.getDb().exec("DELETE FROM users");
  db.setAppSetting("registration_enabled", "false");
  const both = await Promise.all(["a", "b"].map((name) => send(registerRoute.POST, { body: { email: `${name}@example.test`, name, password } })));
  assert.deepEqual(both.map(({ status }) => status).sort(), [201, 403]);
  assert.deepEqual(db.getDb().prepare("SELECT role FROM users").all().map((row) => row.role), ["admin"]);
  db.setAppSetting("registration_enabled", "true");
  const same = await Promise.all([1, 2].map(() => send(registerRoute.POST, { body: { email: "same@example.test", name: "s", password } })));
  assert.deepEqual(same.map(({ status }) => status).sort(), [201, 409]);
});

/** 把时钟往后拨再执行 */
async function later<T>(milliseconds: number, action: () => Promise<T>): Promise<T> {
  const { now } = Date;
  Date.now = () => now() + milliseconds;
  try {
    return await action();
  } finally {
    Date.now = now;
  }
}

test("a user can end the other logins, and a copy of the current cookie dies with them", async () => {
  const [mine, elsewhere] = [createUserSession(member).token, createUserSession(member).token];
  const others = createUserSession(admin).token;
  const cookie = `${sessionCookieName()}=${mine}`;
  assert.equal((await send(logoutOthersRoute.POST, { cookie, body: "" })).body.code, "password_required");
  assert.equal((await send(logoutOthersRoute.POST, { cookie, body: { currentPassword: "wrong" } })).body.code, "password_incorrect");
  const done = await send(logoutOthersRoute.POST, { cookie, body: { currentPassword: password } });
  assert.deepEqual(done.body, { ended: 1 });
  const fresh = done.cookie?.split(";")[0].split("=")[1] ?? "";
  const alive = async (token: string) => (await send(meRoute.GET, { method: "GET", cookie: `${sessionCookieName()}=${token}` })).body.user !== null;
  // 被复制的就是当前这个 Cookie：它也要失效，当前浏览器换成响应里的新登录
  assert.deepEqual([await alive(mine), await alive(elsewhere), await alive(fresh), await alive(others)], [false, false, true, true]);
  // 普通成员用完次数同样会失去这个登录，但不进管理员的安全提醒
  for (let index = 0; index < 10; index += 1) await send(logoutOthersRoute.POST, { cookie: `${sessionCookieName()}=${fresh}`, body: { currentPassword: "wrong" } });
  assert.equal(await alive(fresh), false);
  assert.equal(db.getDb().prepare("SELECT COUNT(*) AS n FROM admin_changes").get()?.n, 0);
});

test("a login that ends while its password is being checked is not turned into a new one", async () => {
  for (const end of [() => db.updateUser(member, { status: "disabled" }), () => db.setUserPassword(member, passwordHash)]) {
    db.updateUser(member, { status: "active" });
    const pending = send(logoutOthersRoute.POST, { cookie: cookieFor(member), body: { currentPassword: password } });
    await new Promise((resolve) => setImmediate(resolve));
    end();
    const { body, cookie, status } = await pending;
    assert.deepEqual([status, body.code, cookie], [401, "login_required", null]);
    assert.equal(db.getDb().prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n, 0);
  }
});

test("expired logins are removed by the hourly maintenance", async () => {
  createUserSession(member);
  createUserSession(admin);
  db.getDb().prepare("UPDATE sessions SET expires_at = '2026-01-01T00:00:00.000Z' WHERE user_id = ?").run(member);
  const { log } = console;
  console.log = () => undefined;
  try {
    await runMaintenance();
  } finally {
    console.log = log;
  }
  assert.deepEqual(db.getDb().prepare("SELECT user_id FROM sessions").all().map((row) => row.user_id), [admin]);
});

// ---- 请求体大小 ----

test("a huge body is turned away before it is read or parsed", async () => {
  let sent = 0;
  const huge = () => new ReadableStream({
    pull(controller) {
      sent += 1;
      if (sent > 200) controller.close();
      else controller.enqueue(new TextEncoder().encode("x".repeat(64 * 1024)));
    },
  });
  for (const [handler, cookie, most] of [[loginRoute.POST, undefined, 3], [registerRoute.POST, undefined, 3], [tasksRoute.POST, cookieFor(member), 7], [adminSettingsRoute.PUT, cookieFor(admin), 7]] as const) {
    sent = 0;
    const { body, status } = await send(handler, { method: handler === adminSettingsRoute.PUT ? "PUT" : "POST", cookie, body: huge() });
    assert.deepEqual([status, body.error, sent <= most], [413, "请求内容过大", true], String(sent));
  }
});

test("the largest contents the site allows still fit", async () => {
  // 汉字在 JSON 里占 3 个字节
  const cookie = cookieFor(admin);
  const long = "汉".repeat(10_000);
  const task = await send(tasksRoute.POST, { cookie, body: { mode: "text_to_image", prompt: long, negativePrompt: long, modelId: "missing" } });
  assert.ok(task.status !== 413 && !/过大/.test(task.body.error), task.body.error);
  const ids = Array.from({ length: 500 }, () => "m".repeat(200));
  const { POST: sync } = await import("../app/api/admin/image-models/sync/route");
  assert.equal((await send(sync, { cookie, body: { channelId: "missing", models: ids.map((id) => "模".repeat(id.length)), refresh: ids } })).status, 404);
  // 画布：3 MB 照常保存，超过上限时给出原来的提示
  const canvas = (size: number) => send(canvasRoute.PUT, { method: "PUT", cookie, body: { ownerId: admin, baseVersion: null, format: 1, name: "画布", snapshot: { data: "x".repeat(size) } } });
  assert.equal((await canvas(3 * 1024 * 1024)).status, 200);
  const tooBig = await canvas(11 * 1024 * 1024);
  assert.deepEqual([tooBig.status, tooBig.body.error], [413, "画布内容过大，请先删除不需要的素材后再保存"]);
  assert.equal((await send(canvasRoute.PUT, { method: "PUT", cookie, body: "{" })).status, 400);
});

test("a reference image near the limit still uploads, from this site only", async () => {
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(15 * 1024 * 1024, 7)]);
  const form = () => {
    const data = new FormData();
    data.append("image", new File([png], "参考图.png", { type: "image/png" }));
    return data;
  };
  const uploaded = await send(sourceImagesRoute.POST, { cookie: cookieFor(member), headers: own[0], body: form() });
  assert.equal(uploaded.status, 201, uploaded.body.error);
  assert.equal((await send(sourceImagesRoute.POST, { cookie: cookieFor(member), headers: foreign[1], body: form() })).status, 403);
});

test("a mistake in the JSON is a 400 that quotes nothing back", async () => {
  const { body, status } = await send(loginRoute.POST, { body: `{"email":"a@b.c","password":"${password}` });
  assert.deepEqual([status, body.error], [400, "请求内容不是有效的 JSON"]);
});

test("server faults leave a line in the log, refusals do not", async () => {
  const lines: string[] = [];
  const { error } = console;
  console.error = (...parts: unknown[]) => void lines.push(parts.join(" "));
  try {
    assert.equal((await login({}, "member@example.test", "wrong")).status, 401);
    assert.deepEqual(lines, []);
    db.getDb().exec("PRAGMA query_only = 1");
    assert.equal((await login()).status, 500);
  } finally {
    console.error = error;
  }
  assert.equal(lines.length, 1);
  assert.match(lines[0], /^request failed: Error ERR_SQLITE_ERROR 8 attempt to write a readonly database$/);
});

// ---- 渠道密钥 ----

test("the channel key is never sent to a new address without being entered again", async () => {
  const cookie = cookieFor(admin);
  const save = (body: object) => send(adminSettingsRoute.PUT, { method: "PUT", cookie, body });
  const channel = { id: "c1", name: "中转", enabled: true, priority: 1, baseUrl: "https://relay.example.com/v1", model: "m" };
  assert.equal((await save({ imageProviderChannels: [{ ...channel, apiKey: "sk-first" }] })).status, 200);
  const stored = () => db.getImageProviderChannels().map(({ apiKey, baseUrl, name }) => [name, baseUrl, apiKey].join(" "));
  const moved = await save({ siteTitle: "不应保存", imageProviderChannels: [{ ...channel, baseUrl: "http://10.0.0.5:9000/x", apiKey: null }] });
  assert.deepEqual([moved.status, moved.body.error], [400, "修改渠道「中转」的 Base URL 时需要重新填写 API Key"]);
  assert.deepEqual([stored(), db.getAppSetting("site_title")], [["中转 https://relay.example.com/v1 sk-first"], null]);
  // 改名、多一个斜杠、主机名大小写不算换地址；重新填写密钥就可以换
  assert.equal((await save({ imageProviderChannels: [{ ...channel, name: "改名", baseUrl: "https://RELAY.example.com/v1/" }] })).status, 200);
  assert.equal((await save({ imageProviderChannels: [{ ...channel, baseUrl: "https://other.example.com/v1", apiKey: "sk-second" }] })).status, 200);
  assert.deepEqual(stored(), ["中转 https://other.example.com/v1 sk-second"]);
  // 现有页面会同时提交列表和这个旧字段，不能因此报错
  assert.equal((await save({ sub2apiBaseUrl: "https://relay.example.com/v1", imageProviderChannels: [channel].map((item) => ({ ...item, baseUrl: "https://other.example.com/v1" })) })).status, 200);
});

test("installations that never saved a channel list are protected through their single address too", async () => {
  const cookie = cookieFor(admin);
  const save = (body: object) => send(adminSettingsRoute.PUT, { method: "PUT", cookie, body });
  db.setAppSetting("sub2api_base_url", "https://relay.example.com/v1");
  db.setAppSetting("sub2api_api_key", "sk-first");
  assert.equal(db.getImageProviderChannels()[0].apiKey, "sk-first");
  const moved = await save({ sub2apiBaseUrl: "http://10.0.0.5:9000/x", siteTitle: "不应保存" });
  assert.deepEqual([moved.status, moved.body.error], [400, "修改 Base URL 时需要重新填写 API Key"]);
  assert.deepEqual([db.getImageProviderChannels()[0].baseUrl, db.getAppSetting("site_title")], ["https://relay.example.com/v1", null]);
  assert.equal((await save({ sub2apiBaseUrl: "https://relay.example.com/v1/", siteTitle: "可以" })).status, 200);
  assert.equal((await save({ sub2apiBaseUrl: "https://new.example.com/v1", sub2apiApiKey: "sk-second" })).status, 200);
  assert.deepEqual([db.getImageProviderChannels()[0].baseUrl, db.getImageProviderChannels()[0].apiKey], ["https://new.example.com/v1", "sk-second"]);
});
