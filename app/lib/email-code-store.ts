// 注册验证码的表和读写。所有写操作都要求调用方已开启事务。这里不引用 lib/db.ts，避免循环依赖。
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

interface EmailCodeRow {
  id: string;
  email: string;
  code_hash: string;
  failed_attempts: number;
  created_at: string;
  expires_at: string;
}

/**
 * 每发一次一行，只有同一邮箱最新的一行有效，因此重新发送之后旧的自动作废。发送失败时删掉那一行，之前的恢复有效。
 * 各项发送次数也从这里数。closed_at 是用掉或输错太多次而作废的时间。
 */
export function createEmailCodeSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS email_codes (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      failed_attempts INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      closed_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_email_codes_email ON email_codes (email, created_at);
    CREATE INDEX IF NOT EXISTS idx_email_codes_created ON email_codes (created_at);
  `);
}

/** 每一行用自己的编号作盐，相同的验证码存下来也不同 */
const hashCode = (id: string, code: string): string => crypto.createHash("sha256").update(`${id}:${code}`).digest("hex");

export function insertEmailCode(database: DatabaseSync, { code, email, expiresAt, now }: { email: string; code: string; now: string; expiresAt: string }): string {
  const id = crypto.randomUUID();
  database.prepare("INSERT INTO email_codes (id, email, code_hash, created_at, expires_at) VALUES (?, ?, ?, ?, ?)").run(id, email, hashCode(id, code), now, expiresAt);
  return id;
}

export function deleteEmailCode(database: DatabaseSync, id: string): void {
  database.prepare("DELETE FROM email_codes WHERE id = ?").run(id);
}

/** 这个邮箱现在有效的验证码：最新的一行，而且没有过期、用掉或作废 */
export function currentEmailCode(database: DatabaseSync, email: string, now: string): EmailCodeRow | null {
  const row = database.prepare("SELECT * FROM email_codes WHERE email = ? ORDER BY created_at DESC, rowid DESC LIMIT 1").get(email) as unknown as (EmailCodeRow & { closed_at: string | null }) | undefined;
  return row && row.closed_at === null && row.expires_at > now ? row : null;
}

export function matchesCode(row: EmailCodeRow, code: string): boolean {
  return crypto.timingSafeEqual(Buffer.from(hashCode(row.id, code)), Buffer.from(row.code_hash));
}

/** 记一次输错，返回还能再试几次；用完时这个验证码作废 */
export function countWrongCode(database: DatabaseSync, row: EmailCodeRow, maxAttempts: number, now: string): number {
  const left = Math.max(0, maxAttempts - row.failed_attempts - 1);
  database.prepare("UPDATE email_codes SET failed_attempts = failed_attempts + 1, closed_at = ? WHERE id = ?").run(left === 0 ? now : null, row.id);
  return left;
}

export function closeEmailCode(database: DatabaseSync, id: string, now: string): void {
  database.prepare("UPDATE email_codes SET closed_at = ? WHERE id = ?").run(now, id);
}

/** 某个时间之后发过几封，包括正在发的；不写 email 时是全站的 */
export function countEmailCodes(database: DatabaseSync, since: string, email?: string): { count: number; firstAt: string | null; lastAt: string | null } {
  const row = database
    .prepare(`SELECT COUNT(*) AS count, MIN(created_at) AS firstAt, MAX(created_at) AS lastAt FROM email_codes WHERE created_at > ?${email === undefined ? "" : " AND email = ?"}`)
    .get(...(email === undefined ? [since] : [since, email]));
  return { count: Number(row?.count ?? 0), firstAt: (row?.firstAt as string | null) ?? null, lastAt: (row?.lastAt as string | null) ?? null };
}

export const deleteOldEmailCodes = (database: DatabaseSync, before: string): number => Number(database.prepare("DELETE FROM email_codes WHERE created_at < ?").run(before).changes);
