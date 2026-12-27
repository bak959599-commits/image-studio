// 管理员权限的变更，以及可能有人在猜密码的记录。写操作要求调用方已开启事务。这里不引用 lib/db.ts，避免循环依赖。
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export type AdminChangeAction = "created" | "promoted" | "demoted" | "disabled" | "enabled" | "deleted";
/** password_exhausted：某个登录在确认密码时连续输错，已被强制退出；login_failures：一小时内登录失败很多次 */
export type SecurityAlertKind = "password_exhausted" | "login_failures";

export interface Person {
  id: string;
  name: string;
  email: string;
}

/** 名字和邮箱都存当时的值：之后账号被删除也能查到 */
export function createAdminLogSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS admin_changes (
      id TEXT PRIMARY KEY,
      action TEXT NOT NULL,
      user_id TEXT NOT NULL,
      user_name TEXT NOT NULL,
      user_email TEXT NOT NULL,
      actor_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_email TEXT NOT NULL,
      changed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_admin_changes_at ON admin_changes (changed_at);
  `);
}

export function insertAdminChange(database: DatabaseSync, input: { action: AdminChangeAction | SecurityAlertKind; user: Person; actor: Person; now: string }): void {
  const { action, actor, now, user } = input;
  database
    .prepare("INSERT INTO admin_changes (id, action, user_id, user_name, user_email, actor_id, actor_name, actor_email, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(`adm_${crypto.randomUUID().replaceAll("-", "").slice(0, 18)}`, action, user.id, user.name, user.email, actor.id, actor.name, actor.email, now);
}

export interface AdminGrant {
  userId: string;
  name: string;
  email: string;
  action: "created" | "promoted" | "enabled";
  at: string;
  actorName: string;
  actorEmail: string;
  /** 现在是否仍是可用的管理员 */
  active: boolean;
}

/** 某个时间之后新增、被提升或重新启用的管理员 */
export function listAdminGrants(database: DatabaseSync, since: string): AdminGrant[] {
  const rows = database
    .prepare(
      `
      SELECT c.user_id AS userId, c.user_name AS name, c.user_email AS email, c.action, c.changed_at AS at,
        c.actor_name AS actorName, c.actor_email AS actorEmail, COALESCE(u.role = 'admin' AND u.status = 'active', 0) AS active
      FROM admin_changes c LEFT JOIN users u ON u.id = c.user_id
      WHERE c.action IN ('created', 'promoted', 'enabled') AND c.changed_at > ?
      ORDER BY c.changed_at DESC, c.rowid DESC LIMIT 50
    `,
    )
    .all(since) as unknown as Array<Omit<AdminGrant, "active"> & { active: number }>;
  return rows.map((row) => ({ ...row, active: row.active === 1 }));
}

export interface SecurityAlert {
  kind: SecurityAlertKind;
  /** 被猜密码的管理员 */
  name: string;
  email: string;
  /** 最近一次的时间，以及这段时间里一共有几次 */
  at: string;
  count: number;
}

/** 同一个账号的同一种提醒合并成一条：每小时都可能有一条“登录失败很多次”，不能把“某个登录被盗用”挤出去 */
export function listSecurityAlerts(database: DatabaseSync, since: string): SecurityAlert[] {
  return database
    .prepare(
      `
      SELECT action AS kind, user_name AS name, user_email AS email, MAX(changed_at) AS at, COUNT(*) AS count FROM admin_changes
      WHERE action IN ('password_exhausted', 'login_failures') AND changed_at > ?
      GROUP BY action, user_id ORDER BY at DESC LIMIT 50
    `,
    )
    .all(since)
    .map((row) => ({ ...row })) as unknown as SecurityAlert[];
}
