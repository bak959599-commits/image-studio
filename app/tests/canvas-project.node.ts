// 画布保存时的核对：两个标签页、两个进程、旧页面和旧数据都不能悄悄盖掉别处保存的内容，换了账号也不能存进别人的画布。
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { NextRequest } from "next/server";
import * as canvasRoute from "../app/api/canvas-project/route";
import { createUserSession, sessionCookieName } from "../lib/auth";
import { appConfig } from "../lib/config";
import * as db from "../lib/db";
import type { CanvasAttempt } from "./fixtures/canvas-worker";
import { runRace } from "./fixtures/race";

const site = "https://img.shop.test";
const defaults = { ...appConfig };
let workspace = "";
let owner = "";
let other = "";

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "image-studio-canvas-test-"));
  Object.assign(appConfig, defaults, { databasePath: path.join(workspace, "app.db"), imageStorageDir: path.join(workspace, "images"), appBaseUrl: site });
  [owner, other] = ["owner", "other"].map((name) => db.createUser({ email: `${name}@example.test`, name, passwordHash: "x", role: "member", groupId: null, monthlyQuota: null }).id);
});

afterEach(() => {
  db.closeDb();
  Object.assign(appConfig, defaults);
  rmSync(workspace, { force: true, recursive: true });
});

/** 以 userId 登录后读取或保存。没有另外写明时，页面也是这个人打开的 */
async function call(userId: string | null, body?: object, headers: Record<string, string> = {}) {
  const request = new NextRequest(`${site}/api/canvas-project`, {
    method: body === undefined ? "GET" : "PUT",
    headers: { host: "img.shop.test", ...(userId ? { cookie: `${sessionCookieName()}=${createUserSession(userId).token}` } : {}), ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify({ ownerId: userId, ...body }) }),
  });
  const response = await (body === undefined ? canvasRoute.GET(request) : canvasRoute.PUT(request));
  return { status: response.status, body: await response.json() };
}

const read = async (userId = owner) => (await call(userId)).body.project;
const rows = () => db.getDb().prepare("SELECT * FROM canvas_projects ORDER BY user_id").all();
/** 不改变数据库地执行一段操作 */
async function unchanged(run: () => Promise<unknown>): Promise<void> {
  const before = rows();
  await run();
  assert.deepEqual(rows(), before);
}

test("a save names the version it is based on, and gets a new one back", async () => {
  const empty = await read();
  assert.deepEqual([empty.id, empty.ownerId, empty.name, empty.snapshot, empty.version, empty.format], ["canvas_empty", owner, "默认画布", null, null, null]);

  const first = await call(owner, { baseVersion: null, format: 1, name: "海报", snapshot: { nodes: [1] } });
  assert.equal(first.status, 200);
  assert.equal(first.body.project.ownerId, owner);
  assert.deepEqual(await read(), first.body.project);
  assert.deepEqual([first.body.project.name, first.body.project.format, first.body.project.snapshot], ["海报", 1, { nodes: [1] }]);

  const second = await call(owner, { baseVersion: first.body.project.version, format: 2, snapshot: { nodes: [1, 2] } });
  assert.equal(second.status, 200);
  assert.deepEqual(await read(), second.body.project);
  assert.deepEqual([second.body.project.id, second.body.project.name, second.body.project.format], [first.body.project.id, "海报", 2]);
  assert.equal(new Set([null, first.body.project.version, second.body.project.version]).size, 3);
});

test("a save based on an older version is refused and changes nothing", async () => {
  const { version: stale } = (await call(owner, { baseVersion: null, format: 1, snapshot: "A" })).body.project;
  const { snapshot, ...latest } = (await call(owner, { baseVersion: stale, format: 1, snapshot: "B" })).body.project;
  assert.equal(snapshot, "B");
  await unchanged(async () => {
    // 与现在的内容相同也一样：版本不是最新的就不接受
    for (const [baseVersion, content] of [[stale, "C"], [stale, "B"], [null, "C"], ["", "C"], ["cver_made_up", "C"], [latest.id, "C"]]) {
      const refused = await call(owner, { baseVersion, format: 3, name: "改名", snapshot: content });
      assert.deepEqual([refused.status, refused.body], [409, {
        error: "画布已在别处更新，这次没有保存",
        code: "canvas_conflict",
        current: { version: latest.version, format: 1, updatedAt: latest.updatedAt },
      }], String(baseVersion));
    }
  });
  // 用户选择覆盖：以现在的版本为基准再保存一次
  assert.equal((await call(owner, { baseVersion: latest.version, format: 1, snapshot: "C" })).status, 200);
  assert.equal((await read()).snapshot, "C");
});

test("two tabs that both start from an empty canvas do not overwrite each other", async () => {
  const [tabA, tabB] = [await read(), await read()];
  const saved = await call(owner, { baseVersion: tabA.version, format: 1, snapshot: "A" });
  assert.equal(saved.status, 200);
  await unchanged(async () => {
    const refused = await call(owner, { baseVersion: tabB.version, format: 1, snapshot: "B" });
    assert.deepEqual([refused.status, refused.body.current.version], [409, saved.body.project.version]);
  });
});

test("a version without a canvas behind it is refused too", async () => {
  const refused = await call(owner, { baseVersion: "cver_gone", format: 1, snapshot: "A" });
  assert.deepEqual([refused.status, refused.body.current], [409, { version: null, format: null, updatedAt: null }]);
  assert.equal(rows().length, 0);
});

for (const start of ["empty", "saved"] as const) {
  test(`processes saving from the same version at once: only one wins (${start})`, async () => {
    const rounds = 30;
    const users = Array.from({ length: rounds }, (_, index) => db.createUser({ email: `u${index}@example.test`, name: "u", passwordHash: "x", role: "member", groupId: null, monthlyQuota: null }).id);
    const bases = users.map((userId) => (start === "empty" ? null : db.canvasVersion(db.saveCanvasProject({ userId, baseVersion: null, format: 1, snapshot: "start" }).project)));
    const attempts = users.map((userId, index) => `${userId}=${bases[index] ?? ""}`);
    const workers = ["A", "B", "C"];
    const outcomes = await runRace<CanvasAttempt[]>("canvas-worker.ts", workers.map((name) => [appConfig.databasePath, name, ...attempts]));
    let contested = 0;
    users.forEach((userId, index) => {
      const tries = outcomes.map((results) => results[index]);
      const winners = workers.filter((_, worker) => tries[worker].version !== null);
      assert.equal(winners.length, 1, `${winners.length} 个进程都以为自己保存成功了`);
      const winner = tries[workers.indexOf(winners[0])];
      const row = db.getCanvasProject(userId);
      assert.deepEqual([JSON.parse(row?.snapshot_json ?? "null"), row?.version], [winners[0], winner.version]);
      contested += tries.some((other) => other !== winner && other.from < winner.to && other.to > winner.from) ? 1 : 0;
    });
    assert.equal(rows().length, rounds);
    assert.ok(contested > 0, "没有一轮是同时保存的，说明没有真的抢起来");
  });
}

test("a page opened before the upgrade is told to reload, and saves nothing", async () => {
  const outdated = { error: "画布已经升级，这次没有保存。请刷新页面后再编辑", code: "canvas_page_outdated" };
  const oldPage = { ownerId: undefined, snapshot: { document: { store: {} }, session: {} } };
  assert.deepEqual(await call(owner, oldPage), { status: 428, body: outdated });
  assert.equal(rows().length, 0);

  const { version } = (await call(owner, { baseVersion: null, format: 1, snapshot: "new" })).body.project;
  await unchanged(async () => {
    for (const body of [oldPage, { baseVersion: version, snapshot: "x" }, { format: 1, snapshot: "x" }, { ownerId: undefined, baseVersion: version, format: 1, snapshot: "x" }]) {
      assert.deepEqual(await call(owner, body), { status: 428, body: outdated });
    }
  });
});

test("malformed fields are refused, including a missing canvas", async () => {
  const { version: baseVersion } = (await call(owner, { baseVersion: null, format: 1, snapshot: "kept" })).body.project;
  await unchanged(async () => {
    for (const body of [
      { baseVersion, format: 1 },
      { baseVersion, format: 1, snapshot: null },
      { ownerId: 1, baseVersion, format: 1, snapshot: "x" },
      { baseVersion: 1, format: 1, snapshot: "x" },
      { baseVersion: "x".repeat(101), format: 1, snapshot: "x" },
      // 超出范围的整数存得进去，但 node:sqlite 读不出来，这个用户的画布就再也打不开了
      ...[0, -1, 1.5, "1", null, 2 ** 60].map((format) => ({ baseVersion, format, snapshot: "x" })),
    ]) {
      assert.equal((await call(owner, body)).status, 400, JSON.stringify(body));
    }
  });
});

test("a damaged canvas can be told apart from an empty one, and is kept until someone starts over", async () => {
  const { version } = (await call(owner, { baseVersion: null, format: 1, snapshot: { nodes: [1] } })).body.project;
  db.getDb().exec(`UPDATE canvas_projects SET snapshot_json = '{"nodes":[1'`);
  await unchanged(async () => {
    const project = await read();
    // 能保存的内容都不是 null，所以有版本而没有内容只有这一种可能
    assert.deepEqual([project.version, project.format, project.snapshot], [version, 1, null]);
    assert.equal((await call(owner, { baseVersion: null, format: 1, snapshot: { nodes: [] } })).status, 409);
  });
  assert.equal((await call(owner, { baseVersion: version, format: 1, snapshot: { nodes: [] } })).status, 200);
  assert.deepEqual((await read()).snapshot, { nodes: [] });
});

test("a canvas in a format nobody knows is returned as it is", async () => {
  const snapshot = { 未来: ["格式", { deep: null }] };
  const { version } = (await call(owner, { baseVersion: null, format: 999_999, snapshot })).body.project;
  await unchanged(async () => {
    const project = await read();
    assert.deepEqual([project.version, project.format, project.snapshot], [version, 999_999, snapshot]);
  });
});

test("a canvas saved before versions existed can be read and then replaced", async () => {
  const snapshot = { document: { store: { "shape:a": { typeName: "shape" } } }, session: {} };
  const insert = "INSERT INTO canvas_projects (id, user_id, name, snapshot_json, created_at, updated_at) VALUES (?, ?, '旧画布', ?, '2026-01-01', '2026-01-02')";
  db.getDb().prepare(insert).run("canvas_old", owner, JSON.stringify(snapshot));
  let version = "";
  await unchanged(async () => {
    const project = await read();
    assert.deepEqual(project, { id: "canvas_old", ownerId: owner, name: "旧画布", snapshot, version: "canvas_old", format: null, updatedAt: "2026-01-02" });
    version = project.version;
    // 有旧画布的人不能被当成第一次保存
    const refused = await call(owner, { baseVersion: null, format: 1, snapshot: "x" });
    assert.deepEqual([refused.status, refused.body.current], [409, { version, format: null, updatedAt: "2026-01-02" }]);
  });
  assert.equal((await call(owner, { baseVersion: version, format: 1, snapshot: "new" })).status, 200);
  assert.equal((await call(owner, { baseVersion: version, format: 1, snapshot: "again" })).status, 409);
  const row = rows()[0];
  assert.deepEqual([rows().length, row.id, row.name, row.created_at, row.snapshot_json], [1, "canvas_old", "旧画布", "2026-01-01", '"new"']);
});

test("one user's version never opens another user's canvas", async () => {
  const mine = (await call(owner, { baseVersion: null, format: 1, snapshot: "mine" })).body.project;
  const theirs = (await call(other, { baseVersion: null, format: 1, snapshot: "theirs" })).body.project;
  // 同一个浏览器换了账号，之前打开的标签页还会带着原来账号的版本来保存。两张画布保存的次数相同也不能混
  await unchanged(async () => {
    assert.equal((await call(other, { baseVersion: mine.version, format: 1, snapshot: "mine" })).status, 409);
  });
  await call(owner, { baseVersion: mine.version, format: 1, snapshot: "mine 2" });
  assert.deepEqual([(await read(other)).snapshot, (await read(other)).version], ["theirs", theirs.version]);
  assert.equal((await call(other, { baseVersion: theirs.version, format: 1, snapshot: "theirs 2" })).status, 200);
  assert.deepEqual([(await read()).snapshot, (await read(other)).snapshot], ["mine 2", "theirs 2"]);
});

test("a page opened by one user cannot save after someone else logs in", async () => {
  const switched = { status: 412, body: { error: "当前登录的账号已经换了，这次没有保存", code: "canvas_owner_changed" } };
  // 两个人都还没有画布：版本都是 null，只比版本查不出来
  const page = await read();
  const unsaved = { ownerId: page.ownerId, baseVersion: page.version, format: 1, snapshot: "owner's" };
  assert.deepEqual(await call(other, unsaved), switched);
  assert.equal(rows().length, 0);

  // 换回原来的账号，原样重发就能保存
  const mine = (await call(owner, unsaved)).body.project;
  assert.deepEqual([mine.ownerId, mine.snapshot], [owner, "owner's"]);
  const next = { ownerId: owner, format: 1, snapshot: "owner's, edited" };
  await unchanged(async () => assert.deepEqual(await call(other, { ...next, baseVersion: mine.version }), switched));

  const theirs = (await call(other, { baseVersion: null, format: 1, snapshot: "other's" })).body.project;
  await unchanged(async () => {
    // 即使版本恰好是对方现在的那个；返回里也没有对方画布的信息
    for (const baseVersion of [mine.version, theirs.version, null]) {
      assert.deepEqual(await call(other, { ...next, baseVersion }), switched, String(baseVersion));
    }
    for (const ownerId of ["", "usr_missing"]) {
      assert.deepEqual(await call(owner, { ...next, ownerId, baseVersion: mine.version }), switched);
    }
  });
  assert.equal((await call(owner, { ...next, baseVersion: mine.version })).status, 200);
  assert.deepEqual([(await read()).snapshot, (await read(other)).snapshot], ["owner's, edited", "other's"]);
});

test("login, origin and size are still checked", async () => {
  const body = { baseVersion: null, format: 1, snapshot: "x" };
  assert.deepEqual([(await call(null)).status, (await call(null, body)).status], [401, 401]);
  assert.equal((await call(owner, body, { origin: "https://evil.example" })).status, 403);
  const tooLarge = { status: 413, body: { error: "画布内容过大，请先删除不需要的素材后再保存" } };
  assert.deepEqual(await call(owner, { ...body, snapshot: "x".repeat(5 * 1024 * 1024) }), tooLarge);
  assert.deepEqual(await call(owner, { ...body, snapshot: "x".repeat(10 * 1024 * 1024) }), tooLarge);
  assert.equal(rows().length, 0);
  assert.equal((await call(owner, { ...body, snapshot: "x".repeat(5 * 1024 * 1024 - 2) })).status, 200);
});
