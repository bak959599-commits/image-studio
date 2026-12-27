// 旧版本留下的数据库能被现在的代码打开，并且升级后的结构与新建的相同。
//
// 只测“能不能打开”是不够的：建表语句里直接加的列对已有的表不起作用，可空改成不可空、改了约束也看不出来，因此逐表比较。
// 以后修改表结构后这里失败，说明漏了 ensureColumn，或改了 ALTER TABLE 改不了的约束（见 docs/ARCHITECTURE.md 的“数据升级约定”）。
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, test } from "node:test";
import assert from "node:assert/strict";
import { appConfig } from "../lib/config";
import * as db from "../lib/db";

let workspace = "";

beforeEach(() => {
  workspace = mkdtempSync(path.join(tmpdir(), "image-studio-schema-test-"));
  Object.assign(appConfig, { imageApiBaseUrl: "", imageApiKey: "" });
});

afterEach(() => {
  db.closeDb();
  rmSync(workspace, { force: true, recursive: true });
});

/** 建表语句里的全部 CHECK(...)，按括号配对取出 */
function checksOf(sql: string): string[] {
  return [...sql.matchAll(/\bCHECK\s*\(/gi)].map(({ 0: head, index }) => {
    let depth = 0;
    let end = index + head.length - 1;
    do {
      depth += sql[end] === "(" ? 1 : sql[end] === ")" ? -1 : 0;
      end += 1;
    } while (depth > 0 && end < sql.length);
    return sql.slice(index, end).replace(/\s+/g, " ");
  }).sort();
}

/** 每张表的列（与顺序无关：补加的列总在最后）、CHECK、UNIQUE 和外键，以及全部索引和触发器 */
function structure(): Record<string, unknown> {
  const all = (sql: string) => db.getDb().prepare(sql).all() as Array<Record<string, unknown>>;
  const tables = all("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").map(({ name, sql }) => [
    name,
    {
      columns: all(`PRAGMA table_xinfo(${name})`).map(({ dflt_value: value, name: column, notnull, pk, type }) => [column, type, notnull, value, pk].join(" ")).sort(),
      checks: checksOf(String(sql)),
      // UNIQUE 约束产生的索引没有建立语句，不在下面的索引里
      uniques: all(`PRAGMA index_list(${name})`)
        .filter(({ origin }) => origin === "u")
        .map(({ name: index }) => all(`PRAGMA index_info(${index})`).map(({ name: column }) => column).join())
        .sort(),
      foreignKeys: all(`PRAGMA foreign_key_list(${name})`).map(({ from, on_delete: onDelete, on_update: onUpdate, table, to }) => [from, table, to, onDelete, onUpdate].join(" ")).sort(),
    },
  ]);
  const others = all("SELECT type || ' ' || name AS name, sql FROM sqlite_master WHERE type IN ('index', 'trigger') AND sql IS NOT NULL ORDER BY 1").map(({ name, sql }) => [
    name,
    String(sql).replace(/\s+/g, " "),
  ]);
  return Object.fromEntries([...tables, ...others]);
}

function open(file: string): void {
  db.closeDb();
  appConfig.databasePath = path.join(workspace, file);
}

test("upgrading ends every login exactly once", () => {
  const old = new DatabaseSync(path.join(workspace, "old.db"));
  old.exec(readFileSync(path.join(__dirname, "fixtures/schema-before-recharge.sql"), "utf8"));
  old.exec(`INSERT INTO users (id, email, name, password_hash, role, status, created_at, updated_at) VALUES ('u', 'a@example.test', 'a', 'x', 'admin', 'active', '2026-01-01', '2026-01-01');
    INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES ('s', 'u', 'copied-before-the-upgrade', '2099-01-01', '2026-01-01')`);
  old.close();
  open("old.db");
  // 只换 Cookie 的名字是不够的：会话表里存的是令牌的摘要，换个名字还能继续用
  assert.equal(db.getSessionByTokenHash("copied-before-the-upgrade"), null);
  db.createSession({ userId: "u", tokenHash: "after", expiresAt: "2099-01-01" });
  open("old.db");
  assert.notEqual(db.getSessionByTokenHash("after"), null, "再次启动不会让大家重新登录");
});

for (const [fixture, hasRecharge] of [["schema-before-recharge.sql", false], ["schema-with-recharge.sql", true], ["schema-with-redeem.sql", true], ["schema-with-canvas-version.sql", true]] as const) {
  test(`a database from ${fixture} opens and ends up like a new one`, () => {
    const old = new DatabaseSync(path.join(workspace, "old.db"));
    old.exec(readFileSync(path.join(__dirname, "fixtures", fixture), "utf8"));
    old.exec("INSERT INTO users (id, email, name, password_hash, role, status, created_at, updated_at) VALUES ('usr_old', 'old@example.test', 'old', 'x', 'admin', 'active', '2026-01-01', '2026-01-01')");
    old.exec("INSERT INTO canvas_projects (id, user_id, name, snapshot_json, created_at, updated_at) VALUES ('canvas_old', 'usr_old', '旧画布', '{\"store\":{}}', '2026-01-01', '2026-01-02')");
    if (hasRecharge) {
      old.exec(`INSERT INTO recharge_orders (order_no, user_id, amount_fen, credits, credits_per_yuan, pay_type, pay_type_label, title, merchant_id, gateway_url, created_at, expires_at)
        VALUES ('${"1".repeat(32)}', 'usr_old', 1000, 1000, 100, 'alipay', '支付宝', 't', '1001', 'https://pay.example.com', '2026-01-01', '2026-01-01')`);
    }
    old.close();

    open("new.db");
    const expected = structure();
    open("old.db");
    assert.deepEqual(structure(), expected);
    // 再次启动不会重复执行，也不会改变结构；原有的数据还在
    open("old.db");
    assert.deepEqual(structure(), expected);
    assert.equal(db.getUserById("usr_old")?.admin_since, null, "原有的管理员不受 24 小时限制");
    assert.equal(db.getDb().prepare("SELECT COUNT(*) AS n FROM recharge_orders").get()?.n, hasRecharge ? 1 : 0);
    // 旧画布原样保留；没有版本的用 id 代替，不会被当成“还没有画布”
    assert.deepEqual(db.toPublicCanvasProject(db.getCanvasProject("usr_old"), "usr_old"), { id: "canvas_old", ownerId: "usr_old", name: "旧画布", snapshot: { store: {} }, version: "canvas_old", format: null, updatedAt: "2026-01-02" });
  });
}
