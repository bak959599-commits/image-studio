// 卡密、批次、兑换记录、接口密钥和操作记录的表结构与读写。
// 所有写操作都要求调用方已开启事务。这里不引用 lib/db.ts，避免循环依赖。
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Person } from "./admin-log";
import { displayOf, generateCode, maskCode, normalizeCode } from "./redeem-code";
import type { RedeemCall, RedeemCodeStatus, RedeemLogAction, RedeemSource, RedeemTotals } from "./redeem-types";

export interface RedeemCodeRow {
  id: string;
  /** 规范化后的写法，比较和搜索用 */
  code: string;
  /** 分组显示的写法，导出和给管理员看 */
  display: string;
  batch_id: string;
  source: RedeemSource;
  /** 通过接口生成时是哪个密钥 */
  key_id: string | null;
  credits: number;
  max_uses: number;
  used_count: number;
  expires_at: string | null;
  disabled_at: string | null;
  /** 按什么范围停用的。没有停用，或已经作废时为 null */
  disabled_scope: DisabledScope | null;
  voided_at: string | null;
  /** 停用或作废的原因 */
  disable_reason: string | null;
  exported_at: string | null;
  created_at: string;
  /** 由上面几项算出来，不会与它们不一致。过期与当前时间有关，不在里面 */
  state: "active" | "used" | "disabled" | "voided";
}

/** 停用的范围，从小到大 */
export type DisabledScope = "single" | "batch" | "key";

export interface RedeemBatchRow {
  id: string;
  source: RedeemSource;
  note: string;
  credits: number | null;
  max_uses: number;
  quantity: number;
  total_credits: number;
  expires_at: string | null;
  /** 后台创建时是管理员；通过接口创建时是密钥的名字，邮箱为空 */
  actor_id: string;
  actor_name: string;
  actor_email: string | null;
  api_key_id: string | null;
  /** 调用方传来的去重标识，以及当时的参数 */
  request_id: string | null;
  request_json: string | null;
  replayed_at: string | null;
  created_at: string;
}

export interface RedeemKeyRow {
  id: string;
  name: string;
  secret_hash: string;
  enabled: number;
  allowed_ips: string;
  daily_credits: number;
  max_credits_per_call: number;
  creator_id: string;
  creator_name: string;
  creator_email: string;
  created_at: string;
  last_used_at: string | null;
  last_used_ip: string | null;
  conflicts: number;
  conflicts_since: string | null;
  deleted_at: string | null;
}

/** 上线之后再加列要用 ensureColumn（见 docs/ARCHITECTURE.md 的“数据升级约定”），直接改下面的建表语句对已有的数据库不起作用 */
export function createRedeemSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS redeem_batches (
      id TEXT PRIMARY KEY,
      source TEXT NOT NULL CHECK (source IN ('generated', 'manual', 'api')),
      note TEXT NOT NULL,
      credits INTEGER,
      max_uses INTEGER NOT NULL,
      quantity INTEGER NOT NULL,
      total_credits INTEGER NOT NULL,
      expires_at TEXT,
      actor_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_email TEXT,
      api_key_id TEXT,
      request_id TEXT,
      request_json TEXT,
      -- 生成一段时间之后，第一次用去重标识重取的时间，用来限制一个密钥能重取多少批
      replayed_at TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_redeem_batches_created ON redeem_batches (created_at);
    -- 每个密钥近 24 小时发了多少
    CREATE INDEX IF NOT EXISTS idx_redeem_batches_key ON redeem_batches (api_key_id, created_at) WHERE api_key_id IS NOT NULL;
    -- 同一个密钥的同一个去重标识只能生成一批，应用检查之外由它兜底；后台也用它按去重标识查找
    CREATE UNIQUE INDEX IF NOT EXISTS idx_redeem_batches_request ON redeem_batches (request_id, api_key_id) WHERE request_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS redeem_codes (
      id TEXT PRIMARY KEY,
      code TEXT NOT NULL UNIQUE,
      display TEXT NOT NULL,
      batch_id TEXT NOT NULL,
      source TEXT NOT NULL,
      key_id TEXT,
      credits INTEGER NOT NULL CHECK (credits > 0),
      max_uses INTEGER NOT NULL CHECK (max_uses > 0),
      used_count INTEGER NOT NULL DEFAULT 0 CHECK (used_count >= 0 AND used_count <= max_uses),
      expires_at TEXT,
      disabled_at TEXT,
      -- 单独停用、随整个批次、随整个密钥。范围越小越具体，整个密钥启用时不能把单独停用的批次也恢复
      disabled_scope TEXT CHECK (disabled_scope IN ('single', 'batch', 'key')),
      -- 作废：多半已经给买家退了款，写上之后任何操作都不能清除
      voided_at TEXT,
      disable_reason TEXT,
      -- 最近一次把完整的卡密交出去的时间：导出、接口返回给发卡平台、手动添加（原文本来就在外面）
      exported_at TEXT,
      created_at TEXT NOT NULL,
      state TEXT GENERATED ALWAYS AS (
        CASE WHEN used_count >= max_uses THEN 'used' WHEN voided_at IS NOT NULL THEN 'voided' WHEN disabled_at IS NOT NULL THEN 'disabled' ELSE 'active' END
      ) VIRTUAL
    );
    -- 列表总是按创建时间倒序，因此每个筛选条件后面都跟着它
    CREATE INDEX IF NOT EXISTS idx_redeem_codes_created ON redeem_codes (created_at);
    CREATE INDEX IF NOT EXISTS idx_redeem_codes_state ON redeem_codes (state, created_at);
    -- 后面几列让每个批次的合计只读索引就能算出来
    CREATE INDEX IF NOT EXISTS idx_redeem_codes_batch ON redeem_codes (batch_id, created_at, credits, max_uses, used_count);
    CREATE INDEX IF NOT EXISTS idx_redeem_codes_source ON redeem_codes (source, created_at);
    CREATE INDEX IF NOT EXISTS idx_redeem_codes_key ON redeem_codes (key_id, created_at) WHERE key_id IS NOT NULL;

    CREATE TABLE IF NOT EXISTS redeem_redemptions (
      id TEXT PRIMARY KEY,
      code_id TEXT NOT NULL,
      user_id TEXT NOT NULL,
      credits INTEGER NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE (code_id, user_id)
    );
    CREATE INDEX IF NOT EXISTS idx_redeem_redemptions_user ON redeem_redemptions (user_id, created_at);

    CREATE TABLE IF NOT EXISTS redeem_keys (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      secret_hash TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      allowed_ips TEXT NOT NULL,
      daily_credits INTEGER NOT NULL,
      max_credits_per_call INTEGER NOT NULL,
      creator_id TEXT NOT NULL,
      creator_name TEXT NOT NULL,
      creator_email TEXT NOT NULL,
      created_at TEXT NOT NULL,
      last_used_at TEXT,
      last_used_ip TEXT,
      -- 去重标识对不上的次数，从 conflicts_since 起算 24 小时。不从调用记录里数：那些记录会清理，也有条数上限
      conflicts INTEGER NOT NULL DEFAULT 0,
      conflicts_since TEXT,
      deleted_at TEXT
    );

    -- 谁在什么时候生成、添加、导出、停用、删除了多少。永久保留
    CREATE TABLE IF NOT EXISTS redeem_logs (
      id TEXT PRIMARY KEY,
      action TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_email TEXT,
      batch_id TEXT,
      key_id TEXT,
      -- 重新下载时，是哪一次导出
      export_id TEXT,
      quantity INTEGER,
      credits INTEGER,
      detail TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_redeem_logs_created ON redeem_logs (created_at);
    CREATE INDEX IF NOT EXISTS idx_redeem_logs_action ON redeem_logs (action, created_at);

    -- 每次停用、启用、作废、删除涉及哪些卡密，以及操作之前的情况。卡密删除之后只有这里查得到
    CREATE TABLE IF NOT EXISTS redeem_log_codes (
      log_id TEXT NOT NULL,
      code TEXT NOT NULL,
      display TEXT NOT NULL,
      batch_id TEXT NOT NULL,
      credits INTEGER NOT NULL,
      previous_state TEXT NOT NULL,
      previous_scope TEXT,
      previous_reason TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_redeem_log_codes_log ON redeem_log_codes (log_id);
    CREATE INDEX IF NOT EXISTS idx_redeem_log_codes_code ON redeem_log_codes (code);

    -- 每次导出包含哪些卡密，供重新下载。一张可能导出过几次，因此不能只在卡密上记一个编号
    CREATE TABLE IF NOT EXISTS redeem_export_codes (
      export_id TEXT NOT NULL,
      code_id TEXT NOT NULL,
      PRIMARY KEY (export_id, code_id)
    ) WITHOUT ROWID;

    -- 开放接口的每一次调用，包括被拒绝的。定期清理
    CREATE TABLE IF NOT EXISTS redeem_calls (
      id TEXT PRIMARY KEY,
      key_id TEXT,
      batch_id TEXT,
      action TEXT NOT NULL,
      status INTEGER NOT NULL,
      error TEXT,
      quantity INTEGER,
      credits INTEGER,
      ip TEXT NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_redeem_calls_created ON redeem_calls (created_at);
    CREATE INDEX IF NOT EXISTS idx_redeem_calls_key ON redeem_calls (key_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_redeem_calls_refused ON redeem_calls (created_at) WHERE error IS NOT NULL;

    -- 扣次数之外的第二道保证：同一个用户对同一张卡密最多只有一条到账流水
    CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_ledger_redeem
      ON credit_ledger (redeem_code_id, user_id) WHERE redeem_code_id IS NOT NULL;
  `);
}

const createId = (prefix: string): string => `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 18)}`;

// ---- 生成 ----

export interface NewBatch {
  source: RedeemSource;
  note: string;
  maxUses: number;
  expiresAt: string | null;
  actor: { id: string; name: string; email: string | null };
  apiKeyId?: string;
  requestId?: string | null;
  requestJson?: string;
  now: string;
}

/** codes 里 display 为空的随机生成 */
export function insertBatch(database: DatabaseSync, batch: NewBatch, codes: Array<{ display?: string; credits: number }>, prefix = ""): string {
  const id = createId("rdb");
  const [{ credits }] = codes;
  database
    .prepare(
      `
      INSERT INTO redeem_batches (
        id, source, note, credits, max_uses, quantity, total_credits, expires_at, actor_id, actor_name, actor_email, api_key_id, request_id, request_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    )
    .run(
      id, batch.source, batch.note, codes.every((item) => item.credits === credits) ? credits : null, batch.maxUses, codes.length,
      codes.reduce((sum, item) => sum + item.credits, 0) * batch.maxUses, batch.expiresAt, batch.actor.id, batch.actor.name, batch.actor.email,
      batch.apiKeyId ?? null, batch.requestId ?? null, batch.requestJson ?? null, batch.now,
    );
  const insert = database.prepare(
    "INSERT INTO redeem_codes (id, code, display, batch_id, source, key_id, credits, max_uses, expires_at, exported_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  // 接口生成的马上交给发卡平台，手动添加的多半已经在发卡网上：都算已经交出去，否则会被当成新的再上架一次
  const exportedAt = batch.source === "generated" ? null : batch.now;
  for (const item of codes) {
    const display = item.display === undefined ? generateCode(prefix) : displayOf(item.display);
    insert.run(createId("rdc"), normalizeCode(display) as string, display, id, batch.source, batch.apiKeyId ?? null, item.credits, batch.maxUses, batch.expiresAt, exportedAt, batch.now);
  }
  return id;
}

export const readBatch = (database: DatabaseSync, id: string): RedeemBatchRow | null =>
  (database.prepare("SELECT * FROM redeem_batches WHERE id = ?").get(id) as RedeemBatchRow | undefined) ?? null;

export const findBatchByRequest = (database: DatabaseSync, apiKeyId: string, requestId: string): RedeemBatchRow | null =>
  (database.prepare("SELECT * FROM redeem_batches WHERE api_key_id = ? AND request_id = ?").get(apiKeyId, requestId) as RedeemBatchRow | undefined) ?? null;

export const readBatchCodes = (database: DatabaseSync, batchId: string): RedeemCodeRow[] =>
  database.prepare("SELECT * FROM redeem_codes WHERE batch_id = ? ORDER BY rowid").all(batchId) as unknown as RedeemCodeRow[];

/** 手动添加过的、长度在 lengths 里的卡密。系统生成的都是随机的，不会成组 */
export const listManualCodes = (database: DatabaseSync, lengths: number[]): string[] =>
  database.prepare("SELECT code FROM redeem_codes WHERE source = 'manual' AND LENGTH(code) IN (SELECT value FROM json_each(?))").all(JSON.stringify(lengths)).map((row) => String(row.code));

// ---- 读取 ----

export const findCode = (database: DatabaseSync, code: string): RedeemCodeRow | null =>
  (database.prepare("SELECT * FROM redeem_codes WHERE code = ?").get(code) as RedeemCodeRow | undefined) ?? null;

/** 一次查很多张，返回已经存在的 */
export function findCodes(database: DatabaseSync, codes: string[]): Map<string, RedeemCodeRow> {
  const rows = database.prepare("SELECT * FROM redeem_codes WHERE code IN (SELECT value FROM json_each(?))").all(JSON.stringify(codes)) as unknown as RedeemCodeRow[];
  return new Map(rows.map((row) => [row.code, row]));
}

/** 这些码里，单独停用过、后来被删除的，以及当时停用的原因 */
export function findStoppedAndDeleted(database: DatabaseSync, codes: string[]): Map<string, string> {
  const rows = database
    .prepare(
      `
      SELECT x.code, COALESCE(x.previous_reason, '') AS reason FROM redeem_log_codes x JOIN redeem_logs l ON l.id = x.log_id
      WHERE x.rowid IN (SELECT MAX(rowid) FROM redeem_log_codes WHERE code IN (SELECT value FROM json_each(?)) GROUP BY code)
        AND l.action = 'deleted' AND x.previous_state = 'disabled' AND x.previous_scope = 'single'
    `,
    )
    .all(JSON.stringify(codes)) as unknown as Array<{ code: string; reason: string }>;
  return new Map(rows.map(({ code, reason }) => [code, reason]));
}

export const statusOf = (row: RedeemCodeRow, now: string): RedeemCodeStatus => (row.state === "active" && row.expires_at !== null && row.expires_at <= now ? "expired" : row.state);

export interface CodeFilter {
  status?: RedeemCodeStatus | null;
  source?: RedeemSource | null;
  batchId?: string | null;
  /** 卡密开头的几位，或完整的卡密，已经规范化 */
  prefix?: string | null;
  /** 开头相同的非常多（例如整批都用同一个前缀）：这时逐张去读比扫一遍还慢，不走开头的索引 */
  isBroadPrefix?: boolean;
  /** 兑换过它的用户 */
  userId?: string | null;
  /** 哪个接口密钥生成的 */
  keyId?: string | null;
  createdSince?: string | null;
  exported?: boolean | null;
  /** 某一次导出包含的 */
  exportId?: string | null;
  ids?: string[] | null;
  now: string;
}

function whereOf(filter: CodeFilter): { where: string; params: string[] } {
  const conditions: string[] = [];
  const params: string[] = [];
  const add = (condition: string, ...values: string[]): void => {
    conditions.push(condition);
    params.push(...values);
  };
  if (filter.status === "expired") add("c.state = 'active' AND c.expires_at <= ?", filter.now);
  else if (filter.status === "active") add("c.state = 'active' AND (c.expires_at IS NULL OR c.expires_at > ?)", filter.now);
  else if (filter.status) add("c.state = ?", filter.status);
  if (filter.source) add("c.source = ?", filter.source);
  if (filter.batchId) add("c.batch_id = ?", filter.batchId);
  // 卡密只有大写字母和数字，~ 比它们都大。用范围而不用 LIKE，才能走唯一索引
  if (filter.prefix) {
    const code = filter.isBroadPrefix ? "+c.code" : "c.code";
    add(`${code} >= ? AND ${code} < ?`, filter.prefix, `${filter.prefix}~`);
  }
  if (filter.keyId) add("c.key_id = ?", filter.keyId);
  if (filter.createdSince) add("c.created_at >= ?", filter.createdSince);
  if (filter.userId) add("c.id IN (SELECT code_id FROM redeem_redemptions WHERE user_id = ?)", filter.userId);
  if (typeof filter.exported === "boolean") add(`c.exported_at IS ${filter.exported ? "NOT" : ""} NULL`);
  if (filter.exportId) add("c.id IN (SELECT code_id FROM redeem_export_codes WHERE export_id = ?)", filter.exportId);
  if (filter.ids) add("c.id IN (SELECT value FROM json_each(?))", JSON.stringify(filter.ids));
  return { where: conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "", params };
}

const broadPrefix = 2_000;
export const isBroadPrefix = (database: DatabaseSync, prefix: string): boolean =>
  (database.prepare("SELECT COUNT(*) AS count FROM (SELECT 1 FROM redeem_codes WHERE code >= ? AND code < ? LIMIT ?)").get(prefix, `${prefix}~`, broadPrefix + 1) as { count: number }).count > broadPrefix;

export function sumCodes(database: DatabaseSync, filter: CodeFilter): RedeemTotals {
  const { params, where } = whereOf(filter);
  const row = database
    .prepare(
      `
      SELECT COUNT(*) AS codes, COALESCE(SUM(c.credits * c.max_uses), 0) AS credits,
        COALESCE(SUM(c.used_count > 0), 0) AS redeemedCodes, COALESCE(SUM(c.used_count * c.credits), 0) AS redeemedCredits
      FROM redeem_codes c ${where}
    `,
    )
    .get(...params);
  return { ...row } as unknown as RedeemTotals;
}

export type RedeemCodeDetail = RedeemCodeRow & { note: string; created_by: string; last_user_id: string | null; last_credits: number | null; last_at: string | null; last_name: string | null; last_email: string | null };

/** 先只用索引挑出这一页，再去读其他表 */
export function listCodes(database: DatabaseSync, filter: CodeFilter, { page, pageSize }: { page: number; pageSize: number }): RedeemCodeDetail[] {
  const { params, where } = whereOf(filter);
  return database
    .prepare(
      `
      SELECT p.*, b.note, b.actor_name AS created_by, r.user_id AS last_user_id, r.credits AS last_credits, r.created_at AS last_at, u.name AS last_name, u.email AS last_email
      FROM (SELECT c.*, c.rowid AS position FROM redeem_codes c ${where} ORDER BY c.created_at DESC, c.rowid DESC LIMIT ? OFFSET ?) p
      JOIN redeem_batches b ON b.id = p.batch_id
      LEFT JOIN redeem_redemptions r ON r.rowid = (SELECT MAX(rowid) FROM redeem_redemptions WHERE code_id = p.id)
      LEFT JOIN users u ON u.id = r.user_id
      ORDER BY p.created_at DESC, p.position DESC
    `,
    )
    .all(...params, pageSize, (page - 1) * pageSize) as unknown as RedeemCodeDetail[];
}

export const listCodeRows = (database: DatabaseSync, filter: CodeFilter, limit: number): RedeemCodeRow[] => {
  const { params, where } = whereOf(filter);
  return database.prepare(`SELECT c.* FROM redeem_codes c ${where} ORDER BY c.created_at DESC, c.rowid LIMIT ?`).all(...params, limit) as unknown as RedeemCodeRow[];
};

export interface RedemptionRow {
  user_id: string;
  credits: number;
  created_at: string;
  user_name: string | null;
  user_email: string | null;
}

export function listRedemptions(database: DatabaseSync, codeId: string, { page, pageSize }: { page: number; pageSize: number }): RedemptionRow[] {
  return database
    .prepare(
      `
      SELECT r.user_id, r.credits, r.created_at, u.name AS user_name, u.email AS user_email
      FROM redeem_redemptions r LEFT JOIN users u ON u.id = r.user_id WHERE r.code_id = ? ORDER BY r.rowid DESC LIMIT ? OFFSET ?
    `,
    )
    .all(codeId, pageSize, (page - 1) * pageSize) as unknown as RedemptionRow[];
}

export interface BatchFilter {
  source: RedeemSource | null;
  keyId: string | null;
  requestId: string | null;
}

export function listBatches(database: DatabaseSync, { keyId, page, pageSize, requestId, source }: BatchFilter & { page: number; pageSize: number }): { batches: RedeemBatchRow[]; total: number } {
  const conditions = ([["source = ?", source], ["api_key_id = ?", keyId], ["request_id = ?", requestId]] as const).flatMap(([condition, value]) => (value === null ? [] : [[condition, value] as const]));
  const where = conditions.length > 0 ? `WHERE ${conditions.map(([condition]) => condition).join(" AND ")}` : "";
  const params = conditions.map(([, value]) => value);
  const { total } = database.prepare(`SELECT COUNT(*) AS total FROM redeem_batches ${where}`).get(...params) as { total: number };
  const batches = database
    .prepare(`SELECT * FROM redeem_batches ${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`)
    .all(...params, pageSize, (page - 1) * pageSize) as unknown as RedeemBatchRow[];
  return { batches, total };
}

// ---- 兑换 ----

export function findRedemption(database: DatabaseSync, codeId: string, userId: string): { credits: number; created_at: string } | null {
  return (database.prepare("SELECT credits, created_at FROM redeem_redemptions WHERE code_id = ? AND user_id = ?").get(codeId, userId) as { credits: number; created_at: string } | undefined) ?? null;
}

/** 占用一次兑换次数；返回 false 表示已经用完、停用或过期，调用方不能加积分 */
export function claimUse(database: DatabaseSync, id: string, now: string): boolean {
  const { changes } = database
    .prepare("UPDATE redeem_codes SET used_count = used_count + 1 WHERE id = ? AND used_count < max_uses AND disabled_at IS NULL AND voided_at IS NULL AND (expires_at IS NULL OR expires_at > ?)")
    .run(id, now);
  return Number(changes) === 1;
}

export function insertRedemption(database: DatabaseSync, input: { codeId: string; userId: string; credits: number; now: string }): void {
  database
    .prepare("INSERT INTO redeem_redemptions (id, code_id, user_id, credits, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(createId("rdr"), input.codeId, input.userId, input.credits, input.now);
}

// ---- 停用、启用、作废、删除、导出 ----

export interface Affected {
  codes: number;
  credits: number;
}

export type CodeChange = "disable" | "enable" | "void" | "delete";
const changeActions = { disable: "disabled", enable: "enabled", void: "voided", delete: "deleted" } as const satisfies Record<CodeChange, RedeemLogAction>;

/** 停用时，已经按更大的范围停用着的也算，转成这次的范围 */
const disableOver: Record<DisabledScope, string> = { single: "'batch', 'key'", batch: "'key'", key: "" };
/** 启用时，只恢复按同样或更大的范围停用的 */
const enableFrom: Record<DisabledScope, string> = { single: "'single', 'batch', 'key'", batch: "'batch', 'key'", key: "'key'" };

/**
 * 每种操作适用于哪些卡密，其余的跳过。
 * - 停用记下范围，范围越小越具体：整个密钥停用期间，又停用了其中一批（查明是别人发的）或某一张（给买家退了款），
 *   之后启用整个密钥时，那一批、那一张仍然停用。反过来，先停用整个密钥，再逐批启用核对过的，是可以的。
 * - 作废是永久的，任何启用都不恢复。
 * - 兑换过的不能删除，否则流水查不到是哪一张；作废的也不能删除，否则重新添加同一个码就又能兑换。
 */
function changeable(change: CodeChange, scope: DisabledScope): string {
  switch (change) {
    case "disable":
      return `(c.state = 'active' OR (c.state = 'disabled' AND c.disabled_scope IN (${disableOver[scope]})))`;
    case "enable":
      return `c.state = 'disabled' AND c.disabled_scope IN (${enableFrom[scope]})`;
    case "void":
      return "c.state IN ('active', 'disabled')";
    case "delete":
      return "c.used_count = 0 AND c.voided_at IS NULL";
  }
}

/**
 * 范围内的全部卡密。之后按它分批处理，期间新增的不算在内。
 * 必须用 id，不能用 rowid：表末尾的行删掉之后，SQLite 会把它们的 rowid 分给新插入的行，后几批就会改到别人刚生成的卡密。
 */
export function listCodeIds(database: DatabaseSync, filter: CodeFilter): string[] {
  const { params, where } = whereOf(filter);
  return database.prepare(`SELECT c.id FROM redeem_codes c ${where} ORDER BY c.rowid`).all(...params).map((row) => String(row.id));
}

export interface CodeChangeInput {
  reason: string;
  actor: { name: string; email: string | null };
  keyId?: string | null;
  now: string;
  /** 分批处理的后几批：接着写同一条操作记录 */
  logId?: string | null;
  /** 只有这一批。只处理了一张时，说明里写上是哪一张 */
  isWhole: boolean;
}

/**
 * 执行并留下记录：涉及哪些卡密、操作之前是什么情况。一张都不适用时什么都不写，返回的 logId 不变。
 * filter 里既有这一批的 ids，也有原来的范围（哪个批次、哪个密钥）：每一批都重新核对范围和状态，编号即使对不上，也不会动到范围之外的。
 */
export function changeCodes(database: DatabaseSync, change: CodeChange, filter: CodeFilter & { ids: string[] }, input: CodeChangeInput): Affected & { logId: string | null } {
  const { actor, isWhole, keyId, now, reason } = input;
  const scope: DisabledScope = filter.keyId ? "key" : filter.batchId ? "batch" : "single";
  const { params, where } = whereOf(filter);
  const rows = database
    .prepare(
      `
      SELECT c.id, c.code, c.batch_id, c.credits * (c.max_uses - c.used_count) AS credits
      FROM redeem_codes c ${where} AND ${changeable(change, scope)}
    `,
    )
    .all(...params) as unknown as Array<{ id: string; code: string; batch_id: string; credits: number }>;
  const credits = rows.reduce((sum, row) => sum + row.credits, 0);
  if (rows.length === 0) {
    return { codes: 0, credits, logId: input.logId ?? null };
  }
  const batches = new Set(rows.map((row) => row.batch_id));
  const batchId = batches.size === 1 ? rows[0].batch_id : null;
  let logId = input.logId ?? null;
  if (logId) {
    database
      .prepare("UPDATE redeem_logs SET quantity = quantity + ?, credits = credits + ?, batch_id = CASE WHEN batch_id = ? THEN batch_id END WHERE id = ?")
      .run(rows.length, credits, batchId, logId);
  } else {
    const detail = [isWhole && rows.length === 1 ? maskCode(rows[0].code) : "", reason].filter(Boolean).join("，");
    logId = insertLog(database, { action: changeActions[change], actor, batchId, keyId, quantity: rows.length, credits, detail, now });
  }
  const target = JSON.stringify(rows.map((row) => row.id));
  database
    .prepare(
      `
      INSERT INTO redeem_log_codes (log_id, code, display, batch_id, credits, previous_state, previous_scope, previous_reason)
      SELECT ?, code, display, batch_id, credits, state, disabled_scope, disable_reason FROM redeem_codes WHERE id IN (SELECT value FROM json_each(?)) ORDER BY rowid
    `,
    )
    .run(logId, target);
  if (change === "delete") {
    database.prepare("DELETE FROM redeem_codes WHERE id IN (SELECT value FROM json_each(?))").run(target);
  } else if (change === "enable") {
    database.prepare("UPDATE redeem_codes SET disabled_at = NULL, disable_reason = NULL, disabled_scope = NULL WHERE id IN (SELECT value FROM json_each(?))").run(target);
  } else {
    database
      .prepare("UPDATE redeem_codes SET disabled_at = COALESCE(disabled_at, ?), voided_at = ?, disable_reason = ?, disabled_scope = ? WHERE id IN (SELECT value FROM json_each(?))")
      .run(now, change === "void" ? now : null, reason, change === "void" ? null : scope, target);
  }
  return { codes: rows.length, credits, logId };
}

export interface LogCodeRow {
  log_id: string;
  code: string;
  display: string;
  batch_id: string;
  credits: number;
  previous_state: RedeemCodeRow["state"];
  previous_scope: DisabledScope | null;
  previous_reason: string | null;
}

export function listLogCodes(database: DatabaseSync, logId: string, { page, pageSize }: { page: number; pageSize: number }): LogCodeRow[] {
  return database.prepare("SELECT * FROM redeem_log_codes WHERE log_id = ? ORDER BY rowid LIMIT ? OFFSET ?").all(logId, pageSize, (page - 1) * pageSize) as unknown as LogCodeRow[];
}

/** 这个码被停用、启用、作废、删除的经过，新的在前。删除之后也查得到 */
export function listCodeHistory(database: DatabaseSync, code: string): Array<LogCodeRow & Pick<RedeemLogRow, "action" | "actor_email" | "actor_name" | "created_at" | "detail">> {
  return database
    .prepare(
      `
      SELECT x.*, l.action, l.actor_name, l.actor_email, l.detail, l.created_at FROM redeem_log_codes x JOIN redeem_logs l ON l.id = x.log_id
      WHERE x.code = ? ORDER BY x.rowid DESC LIMIT 50
    `,
    )
    .all(code) as unknown as Array<LogCodeRow & Pick<RedeemLogRow, "action" | "actor_email" | "actor_name" | "created_at" | "detail">>;
}

/** 记为已经交出去，并记下这次导出包含哪些 */
export function markExported(database: DatabaseSync, exportId: string, ids: string[], now: string): void {
  const target = JSON.stringify(ids);
  database.prepare("UPDATE redeem_codes SET exported_at = ? WHERE id IN (SELECT value FROM json_each(?))").run(now, target);
  database.prepare("INSERT INTO redeem_export_codes (export_id, code_id) SELECT ?, value FROM json_each(?)").run(exportId, target);
}

// ---- 接口密钥 ----

export function insertKey(
  database: DatabaseSync, key: { id: string; name: string; secretHash: string; allowedIps: string[]; dailyCredits: number; maxCreditsPerCall: number; creator: Person; now: string },
): void {
  database
    .prepare(
      `
      INSERT INTO redeem_keys (id, name, secret_hash, allowed_ips, daily_credits, max_credits_per_call, creator_id, creator_name, creator_email, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    )
    .run(key.id, key.name, key.secretHash, JSON.stringify(key.allowedIps), key.dailyCredits, key.maxCreditsPerCall, key.creator.id, key.creator.name, key.creator.email, key.now);
}

/** 已删除的不返回 */
export const readKey = (database: DatabaseSync, id: string): RedeemKeyRow | null =>
  (database.prepare("SELECT * FROM redeem_keys WHERE id = ? AND deleted_at IS NULL").get(id) as RedeemKeyRow | undefined) ?? null;

export const listKeys = (database: DatabaseSync): RedeemKeyRow[] =>
  database.prepare("SELECT * FROM redeem_keys WHERE deleted_at IS NULL ORDER BY created_at DESC, rowid DESC").all() as unknown as RedeemKeyRow[];

export function updateKey(database: DatabaseSync, id: string, key: { name: string; enabled: boolean; allowedIps: string[]; dailyCredits: number; maxCreditsPerCall: number }): void {
  database
    .prepare("UPDATE redeem_keys SET name = ?, enabled = ?, allowed_ips = ?, daily_credits = ?, max_credits_per_call = ? WHERE id = ?")
    .run(key.name, key.enabled ? 1 : 0, JSON.stringify(key.allowedIps), key.dailyCredits, key.maxCreditsPerCall, id);
}

/** 只作标记：批次和调用记录里还要用到它的名字 */
export function deleteKey(database: DatabaseSync, id: string, now: string): void {
  database.prepare("UPDATE redeem_keys SET deleted_at = ?, secret_hash = '' WHERE id = ?").run(now, id);
}

/** 停用某个管理员创建的全部密钥，返回停用了哪些 */
export function disableKeysOf(database: DatabaseSync, creatorId: string): Array<{ id: string; name: string }> {
  return database
    .prepare("UPDATE redeem_keys SET enabled = 0 WHERE creator_id = ? AND enabled = 1 AND deleted_at IS NULL RETURNING id, name")
    .all(creatorId) as unknown as Array<{ id: string; name: string }>;
}

/** 某个时间之后新建、现在还没有删除的密钥 */
export function listNewKeys(database: DatabaseSync, since: string): RedeemKeyRow[] {
  return database.prepare("SELECT * FROM redeem_keys WHERE deleted_at IS NULL AND created_at > ? ORDER BY created_at DESC").all(since) as unknown as RedeemKeyRow[];
}

/** 去重标识对不上：24 小时内累计，过了就重新数 */
export function noteKeyConflict(database: DatabaseSync, id: string, { now, since }: { now: string; since: string }): void {
  database
    .prepare("UPDATE redeem_keys SET conflicts = CASE WHEN conflicts_since > ? THEN conflicts + 1 ELSE 1 END, conflicts_since = CASE WHEN conflicts_since > ? THEN conflicts_since ELSE ? END WHERE id = ?")
    .run(since, since, now, id);
}

/** 这个密钥在某个时间之后重取过多少个不同的批次 */
export function countReplayed(database: DatabaseSync, keyId: string, since: string): number {
  // 只有一天之内生成的才能重取，因此两天之前生成的不用看
  const oldest = new Date(Date.parse(since) - 86_400_000).toISOString();
  return (database.prepare("SELECT COUNT(*) AS count FROM redeem_batches WHERE api_key_id = ? AND created_at > ? AND replayed_at > ?").get(keyId, oldest, since) as { count: number }).count;
}

export function markReplayed(database: DatabaseSync, batchId: string, now: string): void {
  database.prepare("UPDATE redeem_batches SET replayed_at = ? WHERE id = ? AND replayed_at IS NULL").run(now, batchId);
}

export function noteKeyUse(database: DatabaseSync, id: string, ip: string, now: string): void {
  database.prepare("UPDATE redeem_keys SET last_used_at = ?, last_used_ip = ? WHERE id = ?").run(now, ip, id);
}

/** 这个密钥在某个时间之后发了多少；since 为空时是全部 */
export function sumIssued(database: DatabaseSync, keyId: string, since = ""): Affected {
  const row = database
    .prepare("SELECT COALESCE(SUM(quantity), 0) AS codes, COALESCE(SUM(total_credits), 0) AS credits FROM redeem_batches WHERE api_key_id = ? AND created_at > ?")
    .get(keyId, since);
  return { ...row } as unknown as Affected;
}

// ---- 记录 ----

export function insertLog(
  database: DatabaseSync,
  log: { action: RedeemLogAction; actor: { name: string; email: string | null }; batchId?: string | null; keyId?: string | null; exportId?: string | null; quantity?: number; credits?: number; detail?: string; now: string },
): string {
  const id = createId("rdl");
  database
    .prepare("INSERT INTO redeem_logs (id, action, actor_name, actor_email, batch_id, key_id, export_id, quantity, credits, detail, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, log.action, log.actor.name, log.actor.email, log.batchId ?? null, log.keyId ?? null, log.exportId ?? null, log.quantity ?? null, log.credits ?? null, log.detail ?? "", log.now);
  return id;
}

export interface RedeemLogRow {
  id: string;
  action: RedeemLogAction;
  actor_name: string;
  actor_email: string | null;
  batch_id: string | null;
  key_id: string | null;
  export_id: string | null;
  quantity: number | null;
  credits: number | null;
  detail: string;
  created_at: string;
}

export const readLog = (database: DatabaseSync, id: string): RedeemLogRow | null =>
  (database.prepare("SELECT * FROM redeem_logs WHERE id = ?").get(id) as RedeemLogRow | undefined) ?? null;

export function listLogs(database: DatabaseSync, { action, page, pageSize }: { action: RedeemLogAction | null; page: number; pageSize: number }): { logs: RedeemLogRow[]; total: number } {
  const where = action ? "WHERE action = ?" : "";
  const params = action ? [action] : [];
  const { total } = database.prepare(`SELECT COUNT(*) AS total FROM redeem_logs ${where}`).get(...params) as { total: number };
  const logs = database
    .prepare(`SELECT * FROM redeem_logs ${where} ORDER BY created_at DESC, rowid DESC LIMIT ? OFFSET ?`)
    .all(...params, pageSize, (page - 1) * pageSize) as unknown as RedeemLogRow[];
  return { logs, total };
}

export interface RedeemCallRow {
  id: string;
  key_id: string | null;
  key_name: string | null;
  batch_id: string | null;
  action: RedeemCall["action"];
  status: number;
  error: string | null;
  quantity: number | null;
  credits: number | null;
  ip: string;
  created_at: string;
}

export function insertCall(database: DatabaseSync, call: Omit<RedeemCallRow, "id" | "key_name" | "created_at"> & { now: string }): void {
  database
    .prepare("INSERT INTO redeem_calls (id, key_id, batch_id, action, status, error, quantity, credits, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(createId("rdx"), call.key_id, call.batch_id, call.action, call.status, call.error, call.quantity, call.credits, call.ip, call.now);
}

export function listCalls(
  database: DatabaseSync, { keyId, page, pageSize, refusedOnly }: { keyId: string | null; refusedOnly: boolean; page: number; pageSize: number },
): { calls: RedeemCallRow[]; total: number } {
  const conditions = [keyId ? "x.key_id = ?" : "", refusedOnly ? "x.error IS NOT NULL" : ""].filter(Boolean);
  const where = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
  const params = keyId ? [keyId] : [];
  const { total } = database.prepare(`SELECT COUNT(*) AS total FROM redeem_calls x ${where}`).get(...params) as { total: number };
  const calls = database
    .prepare(`SELECT x.*, k.name AS key_name FROM redeem_calls x LEFT JOIN redeem_keys k ON k.id = x.key_id ${where} ORDER BY x.created_at DESC, x.rowid DESC LIMIT ? OFFSET ?`)
    .all(...params, pageSize, (page - 1) * pageSize) as unknown as RedeemCallRow[];
  return { calls, total };
}

export function countCalls(database: DatabaseSync, keyId: string, since: string): { total: number; refused: number } {
  const row = database
    .prepare("SELECT COUNT(*) AS total, COALESCE(SUM(error IS NOT NULL), 0) AS refused FROM redeem_calls WHERE key_id = ? AND created_at > ?")
    .get(keyId, since);
  return { ...row } as unknown as { total: number; refused: number };
}

/** 某个时间之后，每个密钥因为这些原因被拒绝了多少次 */
export function groupRefusals(database: DatabaseSync, since: string, errors: string[]): Array<{ error: string; keyName: string | null; count: number; at: string }> {
  return database
    .prepare(
      `
      SELECT x.error, k.name AS keyName, COUNT(*) AS count, MAX(x.created_at) AS at FROM redeem_calls x LEFT JOIN redeem_keys k ON k.id = x.key_id
      WHERE x.created_at > ? AND x.error IN (SELECT value FROM json_each(?)) GROUP BY x.error, x.key_id ORDER BY at DESC
    `,
    )
    .all(since, JSON.stringify(errors))
    .map((row) => ({ ...row })) as unknown as Array<{ error: string; keyName: string | null; count: number; at: string }>;
}

const isReplay = "(action = 'replay' OR COALESCE(error, '') IN ('request_id_conflict', 'request_id_expired', 'request_id_locked'))";
/**
 * 四类记录分别保留：真的生成或作废了卡密的；与重取有关的，查有没有人在试探以前的订单时要用，不能被大量查询挤掉；
 * 其他带有效密钥的（查询、被拒绝的）；密钥不对的，任何人都能发来。
 */
const callKinds = {
  changing: `key_id IS NOT NULL AND NOT ${isReplay} AND error IS NULL AND quantity IS NOT NULL`,
  replay: `key_id IS NOT NULL AND ${isReplay}`,
  other: `key_id IS NOT NULL AND NOT ${isReplay} AND (error IS NOT NULL OR quantity IS NULL)`,
  unknown: "key_id IS NULL",
};

/** 删除某个时间之前的，并且只保留最近的若干条 */
export function deleteOldCalls(database: DatabaseSync, kind: keyof typeof callKinds, { before, keep }: { before: string; keep: number }): number {
  const where = callKinds[kind];
  return Number(
    database
      .prepare(`DELETE FROM redeem_calls WHERE ${where} AND (created_at < ? OR rowid <= (SELECT rowid FROM redeem_calls WHERE ${where} ORDER BY rowid DESC LIMIT 1 OFFSET ?))`)
      .run(before, keep).changes,
  );
}
