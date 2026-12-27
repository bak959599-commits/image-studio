// 增减管理员需要登录密码，以及在服务器上重设密码。
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import * as settingsRoute from "../app/api/admin/recharge/settings/route";
import * as keysRoute from "../app/api/admin/redeem/keys/route";
import * as logsRoute from "../app/api/admin/redeem/logs/route";
import * as userRoute from "../app/api/admin/users/[id]/route";
import * as usersRoute from "../app/api/admin/users/route";
import * as loginRoute from "../app/api/auth/login/route";
import { createUserSession, getRequestUser, hashPassword, sessionCookieName, verifyPassword } from "../lib/auth";
import { appConfig } from "../lib/config";
import * as db from "../lib/db";

const password = "test-only-password";
const passwordHash = hashPassword(password);
let workspace = "";
let owner = "";

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "image-studio-admin-test-"));
  Object.assign(appConfig, { databasePath: path.join(workspace, "app.db"), imageApiBaseUrl: "", imageApiKey: "" });
  owner = addUser("owner", "admin");
});

afterEach(() => {
  db.closeDb();
  rmSync(workspace, { force: true, recursive: true });
});

const addUser = (name: string, role: "admin" | "member") =>
  db.createUser({ email: `${name}@example.test`, name, passwordHash, role, groupId: null, monthlyQuota: 0 }).id;

type Handler = (request: NextRequest, context: { params: Promise<never> }) => Promise<Response>;

async function send(handler: unknown, userId: string, method: string, body?: object, id = "", token = createUserSession(userId).token): Promise<{ status: number; body: Record<string, never> & { code?: string } }> {
  const request = new NextRequest("http://x.test/", {
    method,
    headers: { cookie: `${sessionCookieName()}=${token}`, "content-type": "application/json" },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  const response = await (handler as Handler)(request, { params: Promise.resolve({ id } as never) });
  return { status: response.status, body: await response.json() };
}

const create = (role: string, extra: object = {}, name = "new", actor = owner) =>
  send(usersRoute.POST, actor, "POST", { email: `${name}@example.test`, name, password, role, groupId: null, monthlyQuota: null, ...extra });
const update = (id: string, body: object, actor = owner) => send(userRoute.PUT, actor, "PUT", body, id);
const remove = (id: string, body?: object, actor = owner) => send(userRoute.DELETE, actor, "DELETE", body, id);
const recentAdmins = async () => (await send(settingsRoute.GET, owner, "GET")).body.settings["recentAdmins"] as Array<Record<string, unknown>>;

test("every change to who is an admin needs the current admin's password", async () => {
  const member = addUser("member", "member");
  const second = addUser("second", "admin");
  const third = addUser("third", "admin");
  const operations: Array<[string, (extra: object) => Promise<{ status: number; body: { code?: string } }>]> = [
    ["create", (extra) => create("admin", extra)],
    ["promote", (extra) => update(member, { role: "admin", ...extra })],
    ["disable", (extra) => update(second, { status: "disabled", ...extra })],
    ["enable", (extra) => update(second, { status: "active", ...extra })],
    ["demote", (extra) => update(second, { role: "member", ...extra })],
    ["delete", (extra) => remove(third, extra)],
  ];
  for (const [name, run] of operations) {
    const before = JSON.stringify(db.listUsers());
    for (const [extra, code] of [[{}, "password_required"], [{ currentPassword: "wrong-password" }, "password_incorrect"]] as const) {
      const { body, status } = await run(extra);
      assert.deepEqual([status, body.code], [403, code], name);
    }
    assert.equal(JSON.stringify(db.listUsers()), before, `${name} 被拒绝时没有改动`);
    assert.ok([200, 201].includes((await run({ currentPassword: password })).status), name);
  }
  const logged = db.getDb().prepare("SELECT action, user_name, actor_name FROM admin_changes ORDER BY rowid").all().map((row) => Object.values(row).join());
  assert.deepEqual(logged, ["created,new,owner", "promoted,member,owner", "disabled,second,owner", "enabled,second,owner", "demoted,second,owner", "deleted,third,owner"]);
});

test("operations on ordinary members work as before, without a password", async () => {
  assert.equal((await create("member")).status, 201);
  const member = db.getUserByEmail("new@example.test")!.id;
  for (const body of [{ name: "renamed", role: "member" }, { status: "disabled" }, { status: "active" }, { monthlyQuota: 5 }]) {
    assert.equal((await update(member, body)).status, 200);
  }
  // 管理员的名字和额度不是权限变化；提交相同的角色也不算
  assert.equal((await update(owner, { name: "boss", role: "admin", status: "active", monthlyQuota: 3 })).status, 200);
  assert.equal((await remove(member)).status, 200);
  assert.equal(db.getDb().prepare("SELECT COUNT(*) AS n FROM admin_changes").get()?.n, 0);
});

test("a stolen session cannot plant an admin, nor demote the owner to restart the 24-hour wait", async () => {
  const mole = addUser("mole", "member");
  assert.equal((await create("admin")).body.code, "password_required");
  assert.equal((await update(mole, { role: "admin" })).body.code, "password_required");
  // 即使已经混进一个管理员，用他的会话也要输入他自己的密码才能动站长；站长的会话被盗时对方没有密码
  const insider = addUser("insider", "admin");
  for (const wait of ["admin_too_new", "password_required"]) {
    for (const extra of [{}, ...(wait === "admin_too_new" ? [{ currentPassword: password }] : [])]) {
      assert.equal((await update(owner, { role: "member", ...extra }, insider)).body.code, wait);
      assert.equal((await update(owner, { status: "disabled", ...extra }, insider)).body.code, wait);
      assert.equal((await remove(owner, extra, insider)).body.code, wait);
    }
    // 满 24 小时之后可以，但仍要他自己的密码
    db.getDb().prepare("UPDATE users SET admin_since = '2026-01-01T00:00:00.000Z' WHERE id = ?").run(insider);
  }
  const { admin_since: since, role, status } = db.getUserById(owner)!;
  assert.deepEqual([role, status, since], ["admin", "active", null]);
});

test("wrong passwords are counted together with the payment settings, per login", async () => {
  const { token } = createUserSession(owner);
  const plant = (currentPassword: string) => send(usersRoute.POST, owner, "POST", { email: "new@example.test", name: "new", password, role: "admin", groupId: null, monthlyQuota: null, currentPassword }, "", token);
  const settings = (currentPassword: string) => send(settingsRoute.PUT, owner, "PUT", { merchantId: "1", currentPassword }, "", token);
  for (let index = 0; index < 5; index += 1) {
    assert.equal((await plant("wrong")).body.code, "password_incorrect");
    assert.equal((await settings("wrong")).body.code, index < 4 ? "password_incorrect" : "password_locked");
  }
  assert.equal((await plant(password)).status, 401, "这个登录已经失效");
  // 其他登录不受影响，不必等 15 分钟
  assert.equal((await create("admin", { currentPassword: password })).status, 201);
});

test("being promoted ends the logins made as a member", async () => {
  const member = addUser("member", "member");
  const { token } = createUserSession(member); // 可能在别人手里
  assert.equal((await update(member, { name: "renamed" })).status, 200);
  assert.equal((await send(settingsRoute.GET, member, "GET", undefined, "", token)).status, 403, "改名不影响登录");
  assert.equal((await update(member, { role: "admin", currentPassword: password })).status, 200);
  assert.equal((await send(settingsRoute.GET, member, "GET", undefined, "", token)).status, 401);
  assert.equal((await send(settingsRoute.GET, member, "GET")).status, 200, "重新登录后是管理员");
});

test("creating an account whose address is taken says so with a code", async () => {
  for (const role of ["member", "admin"]) {
    const { body, status } = await create(role, {}, "owner");
    assert.deepEqual([status, body.code], [409, "email_taken"]);
  }
});

test("a re-enabled admin starts over: old logins are gone and the 24-hour wait applies again", async () => {
  const former = addUser("former", "admin"); // 升级之前就有的管理员，没有获得权限的时间
  db.getDb().prepare("UPDATE users SET admin_since = NULL WHERE id = ?").run(former);
  const { token } = createUserSession(former);
  const read = () => send(settingsRoute.GET, former, "GET", undefined, "", token);
  assert.equal((await read()).status, 200);
  assert.equal((await update(former, { name: "renamed", status: "active", role: "admin" })).status, 200);
  assert.deepEqual([(await read()).status, db.getUserById(former)?.admin_since], [200, null], "只改名字时登录和计时都不变");

  assert.equal((await update(former, { status: "disabled", currentPassword: password })).status, 200);
  assert.equal((await update(former, { status: "active" })).body.code, "password_required");
  assert.equal((await update(former, { status: "active", currentPassword: password })).status, 200);
  assert.equal((await read()).status, 401, "禁用之前的登录不能继续使用");
  assert.equal((await send(settingsRoute.PUT, former, "PUT", { merchantId: "6666", currentPassword: password })).body.code, "admin_too_new");
  assert.deepEqual((await recentAdmins()).map(({ action, email }) => [action, email]), [["enabled", "former@example.test"]]);

  // 降级同样退出所有登录
  const again = createUserSession(former).token;
  assert.equal((await update(former, { role: "member", currentPassword: password })).status, 200);
  assert.equal((await send(settingsRoute.GET, former, "GET", undefined, "", again)).status, 401);
  assert.equal(db.getUserById(former)?.admin_since, null);
});

test("the payment settings list admins added in the last seven days", async () => {
  assert.deepEqual(await recentAdmins(), []);
  await create("admin", { currentPassword: password });
  const member = addUser("member", "member");
  await update(member, { role: "admin", currentPassword: password });
  await update(member, { role: "member", currentPassword: password });
  const listed = await recentAdmins();
  assert.deepEqual(listed.map(({ action, active, actorEmail, email }) => [action, email, active, actorEmail]), [
    ["promoted", "member@example.test", false, "owner@example.test"], ["created", "new@example.test", true, "owner@example.test"],
  ]);
  db.getDb().exec("UPDATE admin_changes SET changed_at = '2026-01-01T00:00:00.000Z'");
  assert.deepEqual(await recentAdmins(), []);
});

function resetPassword(email: string, input: string, ...options: string[]): Promise<{ code: number | null; output: string }> {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, ["--import", "tsx", path.join(__dirname, "../scripts/reset-password.ts"), ...options, email], {
      env: { ...process.env, DATABASE_URL: `file:${appConfig.databasePath}` },
    });
    let output = "";
    child.stdout.on("data", (chunk) => (output += chunk));
    child.stderr.on("data", (chunk) => (output += chunk));
    child.on("exit", (code) => resolve({ code, output }));
    child.stdin.end(input);
  });
}

test("resetting a password also stops the redeem keys that account made, unless told otherwise", async () => {
  const other = addUser("other", "admin");
  const makeKey = (userId: string, name: string) => send(keysRoute.POST, userId, "POST", { name, dailyCredits: 10, maxCreditsPerCall: 10, currentPassword: password });
  for (const [userId, name] of [[owner, "甲"], [owner, "乙"], [other, "丙"]]) assert.equal((await makeKey(userId, name)).status, 201);
  const enabled = async () => ((await send(keysRoute.GET, other, "GET")).body["keys"] as Array<{ name: string; enabled: boolean }>).filter((key) => key.enabled).map((key) => key.name).sort();
  // 参数写错时什么都不做，不能当成没有写
  for (const wrong of [["--keep-key"], ["--keep_keys"], ["-k"], ["--help"], ["other@example.test"]]) {
    const refused = await resetPassword("owner@example.test", "brand-new-password", ...wrong);
    assert.deepEqual([refused.code, /没有修改：不认识的参数 .*用法：.*--keep-keys/.test(refused.output)], [1, true], wrong[0]);
  }
  assert.deepEqual([(await enabled()).length, verifyPassword(password, db.getUserById(owner)!.password_hash)], [3, true]);
  const kept = await resetPassword("owner@example.test", password, "--keep-keys");
  assert.deepEqual([kept.code, /没有停用.*逐个检查/.test(kept.output), await enabled()], [0, true, ["丙", "乙", "甲"].sort()]);
  const { code, output } = await resetPassword("owner@example.test", password);
  assert.deepEqual([code, /已停用：甲、乙|已停用：乙、甲/.test(output), /逐个启用/.test(output), await enabled()], [0, true, true, ["丙"]]);
  const logs = (await send(logsRoute.GET, other, "GET")).body["logs"] as Array<{ action: string; actorName: string; detail: string }>;
  assert.deepEqual(logs.filter(({ action }) => action === "key_changed").map(({ actorName, detail }) => [actorName, detail.slice(1)]), Array(2).fill(["服务器", "，停用：在服务器上重设了创建者的密码（owner@example.test）"]));
});

test("resetting a password reports what happened and ends every existing login", async () => {
  const { token } = createUserSession(owner);
  const isLoggedIn = () => getRequestUser(new NextRequest("http://x.test/", { headers: { cookie: `${sessionCookieName()}=${token}` } })) !== null;
  const login = async (value: string) =>
    (await loginRoute.POST(new NextRequest("http://x.test/", { method: "POST", body: JSON.stringify({ email: "owner@example.test", password: value }) }))).status;
  assert.equal(isLoggedIn(), true);
  for (const input of ["", "\n", "short", "two lines\nof text", "x".repeat(201)]) {
    const { code, output } = await resetPassword("owner@example.test", input);
    assert.deepEqual([code, output.includes("没有修改"), output.includes("已修改")], [1, true, false], JSON.stringify(input));
  }
  assert.equal((await resetPassword("nobody@example.test", "brand-new-password")).code, 1);
  assert.deepEqual([isLoggedIn(), verifyPassword(password, db.getUserById(owner)!.password_hash)], [true, true]);

  // 末尾没有换行也能读到
  const { code, output } = await resetPassword("Owner@Example.test", "brand-new-password");
  assert.deepEqual([code, output.includes("已修改 owner@example.test"), output.includes("brand-new-password"), output.includes("密钥")], [0, true, false, false]);
  assert.equal(isLoggedIn(), false, "之前的登录全部失效");
  assert.deepEqual([await login(password), await login("brand-new-password")], [401, 200]);
  // 旧的登录用完了确认密码的次数；重设密码、重新登录后立即可用，不受它影响
  const stolen = createUserSession(owner).token;
  const save = (currentPassword: string, session?: string) => send(settingsRoute.PUT, owner, "PUT", { merchantId: "1", currentPassword }, "", session);
  for (let index = 0; index < 9; index += 1) await save("wrong", stolen);
  assert.equal((await save("wrong", stolen)).body.code, "password_locked");
  assert.equal((await resetPassword("owner@example.test", "another-password\r\n")).code, 0);
  assert.equal(await login("another-password"), 200);
  assert.equal((await save("another-password")).status, 200);
});
