// 充值订单、异常通知、查单名额和设置修改记录的表结构与读写。
// 所有写操作都要求调用方已开启事务。这里不引用 lib/db.ts，避免循环依赖。
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Person } from "./admin-log";
import { rechargeActionReasons } from "./recharge-types";
import type { AdminOrderStatus, RechargeEventCategory, RechargeEventReason, RechargeReviewResult, RechargeSettingChange, RechargeSource } from "./recharge-types";

export interface RechargeOrderRow {
  order_no: string;
  user_id: string;
  amount_fen: number;
  /** 下单时按当时的比例算好，到账时直接使用 */
  credits: number;
  credits_per_yuan: number;
  pay_type: string;
  pay_type_label: string;
  title: string;
  /** 下单时的收款账户。不同平台可能分配相同的商户号，因此网关地址也要记 */
  merchant_id: string;
  gateway_url: string;
  status: "pending" | "paid";
  /** 平台给出的交易号，只来自已验签的通知或查单。confirmed_at 为空时，平台还没有确认这笔交易收到了钱 */
  trade_no: string | null;
  /** 未经平台核对的入账：管理员填的编号和备注，以及当时为什么不能自动确认、平台的原话。编号没有经过平台确认，因此与 trade_no 分开 */
  manual_trade_no: string | null;
  manual_note: string | null;
  manual_reason: string | null;
  manual_platform_reply: string | null;
  manual_actor_id: string | null;
  manual_actor_name: string | null;
  manual_actor_email: string | null;
  paid_via: RechargeSource | null;
  created_at: string;
  expires_at: string;
  paid_at: string | null;
  /** 支付平台查单确认收到这笔钱的时间。担保入账，以及只凭通知的签名入账的，已到账而这里为空，直到平台确认 */
  confirmed_at: string | null;
  /** 只凭通知的签名入账时，当时为什么没有得到平台的确认。之后得到确认也保留，是否确认只看 confirmed_at */
  unconfirmed_reason: string | null;
  /** 管理员作废的时间。作废的订单 status 仍是 pending，但永远不能到账 */
  voided_at: string | null;
  void_reason: string | null;
  void_actor_id: string | null;
  void_actor_name: string | null;
  void_actor_email: string | null;
  /** 管理员对已到账订单的人工核实结论，见 RechargeReview。只作记录，不改变 confirmed_at，也不加减积分 */
  review_result: RechargeReviewResult | null;
  review_note: string | null;
  reviewed_at: string | null;
  reviewer_id: string | null;
  reviewer_name: string | null;
  reviewer_email: string | null;
}

export type RechargeOrderWithUser = RechargeOrderRow & { user_name: string | null; user_email: string | null };

export interface RechargeEventRow {
  id: string;
  category: RechargeEventCategory;
  reason: RechargeEventReason;
  source: RechargeSource;
  verified: number;
  user_id: string | null;
  user_name: string | null;
  user_email: string | null;
  order_no: string;
  trade_no: string;
  amount: string;
  merchant_id: string;
  trade_status: string;
  related_order_no: string | null;
  /** 这笔订单的另一个交易号，在记录产生时记下：订单上的之后可能会变 */
  other_trade_no: string | null;
  detail: string | null;
  count: number;
  first_seen_at: string;
  last_seen_at: string;
  resolved_at: string | null;
  resolve_note: string | null;
  resolver_id: string | null;
  resolver_name: string | null;
  resolver_email: string | null;
}

/**
 * 通知接口是公开的。平台签名过、需要处理的记录无法伪造，永远不清理；
 * 其余的都可能是有人刷出来的，分别限量，互不影响。
 */
const maxInfoEvents = 500;
const maxUnverifiedActions = 2_000;
const maxUnverifiedActionsPerUser = 5;
/** 同一个用户的订单每分钟最多写这么多条验签失败的记录：轮流用很多笔订单也不能让公开接口每个请求都写库 */
const maxUnverifiedWritesPerMinute = 5;
/** 相同的记录在这段时间内不重复写入 */
const eventRepeatMs = 60_000;
/** 进程中途退出时，占用的查单名额过这么久自动释放；必须长于查单的超时 */
const queryLeaseMs = 15_000;

/** 上线之后再加列要用 ensureColumn（见 docs/ARCHITECTURE.md 的“数据升级约定”），直接改下面的建表语句对已有的数据库不起作用 */
export function createRechargeSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS recharge_orders (
      order_no TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      amount_fen INTEGER NOT NULL CHECK (amount_fen > 0),
      credits INTEGER NOT NULL CHECK (credits > 0),
      credits_per_yuan INTEGER NOT NULL,
      pay_type TEXT NOT NULL,
      pay_type_label TEXT NOT NULL,
      title TEXT NOT NULL,
      merchant_id TEXT NOT NULL,
      gateway_url TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'paid')),
      trade_no TEXT,
      manual_trade_no TEXT,
      manual_note TEXT,
      manual_reason TEXT,
      manual_platform_reply TEXT,
      manual_actor_id TEXT,
      manual_actor_name TEXT,
      manual_actor_email TEXT,
      paid_via TEXT,
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      paid_at TEXT,
      confirmed_at TEXT,
      unconfirmed_reason TEXT,
      voided_at TEXT,
      void_reason TEXT,
      void_actor_id TEXT,
      void_actor_name TEXT,
      void_actor_email TEXT,
      review_result TEXT CHECK (review_result IN ('received', 'reclaimed')),
      review_note TEXT,
      reviewed_at TEXT,
      reviewer_id TEXT,
      reviewer_name TEXT,
      reviewer_email TEXT,
      CHECK (voided_at IS NULL OR status = 'pending')
    );
    CREATE INDEX IF NOT EXISTS idx_recharge_orders_user ON recharge_orders (user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_recharge_orders_created ON recharge_orders (created_at);
    CREATE INDEX IF NOT EXISTS idx_recharge_orders_trade ON recharge_orders (trade_no COLLATE NOCASE) WHERE trade_no IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_recharge_orders_manual ON recharge_orders (manual_trade_no COLLATE NOCASE) WHERE manual_trade_no IS NOT NULL;

    -- 线下核实的编号不能是另一笔订单用过的：一笔付款只能给一笔订单入账。
    -- 应用里先查一次给出清楚的提示，这里兜底。不限制平台确认的 trade_no：已签名的付款必须到账。
    -- 网关或商户号有一个相同就视为同一个平台；都不同时，两家平台给出相同的编号是巧合。
    CREATE TRIGGER IF NOT EXISTS trg_recharge_manual_trade_no
    BEFORE UPDATE OF manual_trade_no ON recharge_orders
    WHEN NEW.manual_trade_no IS NOT NULL AND EXISTS (
      SELECT 1 FROM recharge_orders o
      WHERE o.order_no <> NEW.order_no AND (o.merchant_id = NEW.merchant_id OR o.gateway_url = NEW.gateway_url)
        AND (o.trade_no = NEW.manual_trade_no COLLATE NOCASE OR o.manual_trade_no = NEW.manual_trade_no COLLATE NOCASE)
    )
    BEGIN
      SELECT RAISE(ABORT, 'trade number already used by another order');
    END;

    CREATE TABLE IF NOT EXISTS recharge_events (
      id TEXT PRIMARY KEY,
      fingerprint TEXT NOT NULL UNIQUE,
      category TEXT NOT NULL CHECK (category IN ('action', 'info')),
      reason TEXT NOT NULL,
      source TEXT NOT NULL,
      verified INTEGER NOT NULL,
      user_id TEXT,
      order_no TEXT NOT NULL,
      trade_no TEXT NOT NULL,
      amount TEXT NOT NULL,
      merchant_id TEXT NOT NULL,
      trade_status TEXT NOT NULL,
      related_order_no TEXT,
      other_trade_no TEXT,
      detail TEXT,
      count INTEGER NOT NULL DEFAULT 1,
      first_seen_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      resolved_at TEXT,
      resolve_note TEXT,
      resolver_id TEXT,
      resolver_name TEXT,
      resolver_email TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_recharge_events_seen ON recharge_events (category, verified, last_seen_at);
    CREATE INDEX IF NOT EXISTS idx_recharge_events_order ON recharge_events (order_no);

    -- 每次向网关查单一行：既是并发名额，也用来限制频率。放在数据库里，多个进程共用同一份。
    -- 管理员核对时 user_id 为空，不占用户的次数
    CREATE TABLE IF NOT EXISTS recharge_queries (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      order_no TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT
    );
    CREATE INDEX IF NOT EXISTS idx_recharge_queries_started ON recharge_queries (started_at);

    CREATE TABLE IF NOT EXISTS recharge_setting_changes (
      id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL,
      actor_name TEXT NOT NULL,
      actor_email TEXT NOT NULL,
      account_changed INTEGER NOT NULL,
      sensitive INTEGER NOT NULL,
      changes_json TEXT NOT NULL,
      changed_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_recharge_setting_changes ON recharge_setting_changes (changed_at);

    -- 订单状态之外的第二道保证：一笔订单最多只有一条到账流水
    CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_ledger_recharge
      ON credit_ledger (recharge_order_no) WHERE recharge_order_no IS NOT NULL;
  `);
}

const createId = (prefix: string): string => `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 18)}`;
const before = (now: string, milliseconds: number): string => new Date(new Date(now).getTime() - milliseconds).toISOString();

// ---- 订单 ----

/** 14 位 UTC 时间加 18 位随机数字：不可猜，且满足“纯数字、最多 32 位”的平台 */
export function createOrderNo(now = new Date()): string {
  const random = (): string => String(crypto.randomInt(0, 1_000_000_000)).padStart(9, "0");
  return `${now.toISOString().replace(/\D/g, "").slice(0, 14)}${random()}${random()}`;
}

export function insertOrder(
  database: DatabaseSync,
  order: Omit<RechargeOrderRow, "status" | "trade_no" | "paid_via" | "paid_at" | "confirmed_at" | "unconfirmed_reason" | "voided_at" | `manual_${string}` | `void_${string}` | `review${string}`>,
): void {
  database
    .prepare(
      `
      INSERT INTO recharge_orders (
        order_no, user_id, amount_fen, credits, credits_per_yuan, pay_type, pay_type_label, title, merchant_id, gateway_url,
        created_at, expires_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    )
    .run(
      order.order_no, order.user_id, order.amount_fen, order.credits, order.credits_per_yuan, order.pay_type,
      order.pay_type_label, order.title, order.merchant_id, order.gateway_url, order.created_at, order.expires_at,
    );
}

export function readOrder(database: DatabaseSync, orderNo: string): RechargeOrderRow | null {
  return (database.prepare("SELECT * FROM recharge_orders WHERE order_no = ?").get(orderNo) as RechargeOrderRow | undefined) ?? null;
}

export function countOrders(database: DatabaseSync, userId: string, filter: { since?: string; pendingAt?: string } = {}): number {
  // ISO 时间都以数字开头，因此空字符串表示不限制
  const row = database
    .prepare(
      `
      SELECT COUNT(*) AS count FROM recharge_orders
      WHERE user_id = ? AND created_at > ? AND (? = '' OR (status = 'pending' AND voided_at IS NULL AND expires_at > ?))
    `,
    )
    .get(userId, filter.since ?? "", filter.pendingAt ?? "", filter.pendingAt ?? "") as { count: number };
  return row.count;
}

/** 收款账户：订单属于哪一个，以及当前是哪一个 */
export interface AccountRef {
  merchantId: string;
  gatewayUrl: string;
}

/** 某个时间之后创建、还没有付款也没有作废的订单；给出 except 时只数不属于该账户的 */
export function countUnpaidOrders(database: DatabaseSync, since: string, except?: AccountRef): number {
  const row = database
    .prepare(
      `SELECT COUNT(*) AS count FROM recharge_orders WHERE status = 'pending' AND voided_at IS NULL AND created_at > ?
        ${except ? "AND (merchant_id <> ? OR gateway_url <> ?)" : ""}`,
    )
    .get(since, ...(except ? [except.merchantId, except.gatewayUrl] : [])) as { count: number };
  return row.count;
}

/** 未经平台核对的入账：管理员填写的内容，以及平台当时的答复 */
export interface ManualProof {
  tradeNo: string;
  note: string;
  reason: string;
  platformReply: string;
  actor: Person;
}

/**
 * 只在待支付且没有作废时更新；返回 false 表示没有更新，调用方不能加积分。tradeNo 只能是平台给出的。
 * 平台查单确认过才能不填 unconfirmedReason；担保入账的原因记在 manual 里。
 */
export function markOrderPaid(
  database: DatabaseSync,
  input: { orderNo: string; tradeNo: string; source: RechargeSource; paidAt: string; unconfirmedReason?: string; manual?: ManualProof },
): boolean {
  const { manual, orderNo, paidAt, source, tradeNo, unconfirmedReason } = input;
  const { changes } = database
    .prepare(
      `
      UPDATE recharge_orders SET status = 'paid', trade_no = ?, paid_via = ?, paid_at = ?, confirmed_at = ?, unconfirmed_reason = ?,
        manual_trade_no = ?, manual_note = ?, manual_reason = ?, manual_platform_reply = ?,
        manual_actor_id = ?, manual_actor_name = ?, manual_actor_email = ?
      WHERE order_no = ? AND status = 'pending' AND voided_at IS NULL
    `,
    )
    .run(
      tradeNo || null, source, paidAt, manual || unconfirmedReason !== undefined ? null : paidAt, unconfirmedReason ?? null, manual?.tradeNo ?? null, manual?.note ?? null, manual?.reason ?? null, manual?.platformReply ?? null,
      manual?.actor.id ?? null, manual?.actor.name ?? null, manual?.actor.email ?? null, orderNo,
    );
  return Number(changes) === 1;
}

/** 作废一笔还没有到账的订单；返回 false 表示它已经到账或已经作废 */
export function markOrderVoided(database: DatabaseSync, input: { orderNo: string; reason: string; actor: Person; now: string }): boolean {
  const { changes } = database
    .prepare(
      `
      UPDATE recharge_orders SET voided_at = ?, void_reason = ?, void_actor_id = ?, void_actor_name = ?, void_actor_email = ?
      WHERE order_no = ? AND status = 'pending' AND voided_at IS NULL
    `,
    )
    .run(input.now, input.reason, input.actor.id, input.actor.name, input.actor.email, input.orderNo);
  return Number(changes) === 1;
}

/** 记下管理员对一笔已到账订单的核实结论，重复提交时以最后一次为准；返回 false 表示它还没有到账 */
export function markOrderReviewed(
  database: DatabaseSync, input: { orderNo: string; result: RechargeReviewResult; note: string; actor: Person; now: string },
): boolean {
  const { changes } = database
    .prepare(
      "UPDATE recharge_orders SET review_result = ?, review_note = ?, reviewed_at = ?, reviewer_id = ?, reviewer_name = ?, reviewer_email = ? WHERE order_no = ? AND status = 'paid'",
    )
    .run(input.result, input.note, input.now, input.actor.id, input.actor.name, input.actor.email, input.orderNo);
  return Number(changes) === 1;
}

/** 同一个平台上使用了这个交易号的另一笔订单。判断“同一个平台”的条件与触发器一致；线下核实的优先返回 */
export function findTradeNoUse(
  database: DatabaseSync,
  order: Pick<RechargeOrderRow, "order_no" | "merchant_id" | "gateway_url">,
  tradeNo: string,
): RechargeOrderRow | null {
  const row = database
    .prepare(
      `
      SELECT * FROM recharge_orders
      WHERE order_no <> ? AND (merchant_id = ? OR gateway_url = ?)
        AND (trade_no = ? COLLATE NOCASE OR manual_trade_no = ? COLLATE NOCASE)
      ORDER BY manual_trade_no IS NOT NULL DESC, created_at LIMIT 1
    `,
    )
    .get(order.order_no, order.merchant_id, order.gateway_url, tradeNo, tradeNo) as RechargeOrderRow | undefined;
  return row ?? null;
}

/** 已到账的订单之后才得到平台的确认：补上确认时间，交易号以平台确认的为准。确认过的不再改，只补缺少的交易号 */
export function confirmPayment(database: DatabaseSync, orderNo: string, tradeNo: string, now: string): void {
  database
    .prepare(
      `
      UPDATE recharge_orders SET trade_no = CASE WHEN confirmed_at IS NULL THEN COALESCE(?, trade_no) ELSE COALESCE(trade_no, ?) END,
        confirmed_at = COALESCE(confirmed_at, ?)
      WHERE order_no = ? AND status = 'paid'
    `,
    )
    .run(tradeNo || null, tradeNo || null, now, orderNo);
}

/** 担保入账的订单收到了签名有效、但平台没有确认的通知：只补上交易号，供管理员比对 */
export function noteTradeNo(database: DatabaseSync, orderNo: string, tradeNo: string): void {
  database.prepare("UPDATE recharge_orders SET trade_no = COALESCE(trade_no, ?) WHERE order_no = ? AND status = 'paid'").run(tradeNo, orderNo);
}

/**
 * 清理未付款的订单，返回删除数量。已付款、已作废的永远保留。
 * - 早于 expiredBefore 的删除，还有没处理的异常记录的除外。
 * - 早于 crowdedBefore 的每个用户只留最近 keepPerUser 笔，防止刷单占空间；有过异常记录的不删，即使已标记处理：
 *   那可能是一笔真的付过款、只是还没有重新核对的订单。
 */
export function deleteStaleOrders(database: DatabaseSync, input: { expiredBefore: string; crowdedBefore: string; keepPerUser: number }): number {
  const stale = "status = 'pending' AND voided_at IS NULL AND created_at < ?";
  const expired = database
    .prepare(`DELETE FROM recharge_orders WHERE ${stale} AND order_no NOT IN (SELECT order_no FROM recharge_events WHERE category = 'action' AND resolved_at IS NULL)`)
    .run(input.expiredBefore);
  const crowded = database
    .prepare(
      `
      DELETE FROM recharge_orders WHERE order_no IN (
        SELECT order_no FROM (
          SELECT order_no, ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY created_at DESC, rowid DESC) AS position FROM recharge_orders WHERE ${stale}
        ) WHERE position > ?
      ) AND order_no NOT IN (SELECT order_no FROM recharge_events WHERE category = 'action')
    `,
    )
    .run(input.crowdedBefore, input.keepPerUser);
  return Number(expired.changes) + Number(crowded.changes);
}

export interface OrderFilter {
  userId?: string | null;
  status?: AdminOrderStatus | null;
  /** 订单号、平台交易号、用户名或邮箱 */
  query?: string | null;
  from?: string | null;
  to?: string | null;
  /** 只列出不属于该账户的订单 */
  exceptAccount?: AccountRef | null;
  now: string;
  page: number;
  pageSize: number;
}

export interface OrderPage {
  orders: RechargeOrderWithUser[];
  total: number;
  paid: { count: number; amountFen: number; credits: number };
}

export function listOrders(database: DatabaseSync, filter: OrderFilter): OrderPage {
  const where: string[] = [];
  const params: string[] = [];
  const add = (condition: string, ...values: string[]): void => {
    where.push(condition);
    params.push(...values);
  };
  if (filter.userId) add("o.user_id = ?", filter.userId);
  if (filter.status === "paid") add("o.status = 'paid'");
  if (filter.status === "unconfirmed") add("o.status = 'paid' AND o.confirmed_at IS NULL");
  if (filter.status === "unreviewed") add("o.status = 'paid' AND o.confirmed_at IS NULL AND o.review_result IS NULL");
  if (filter.status === "voided") add("o.voided_at IS NOT NULL");
  if (filter.status === "unpaid") add("o.status = 'pending' AND o.voided_at IS NULL");
  if (filter.status === "pending") add("o.status = 'pending' AND o.voided_at IS NULL AND o.expires_at > ?", filter.now);
  if (filter.status === "expired") add("o.status = 'pending' AND o.voided_at IS NULL AND o.expires_at <= ?", filter.now);
  if (filter.from) add("o.created_at >= ?", filter.from);
  if (filter.to) add("o.created_at < ?", filter.to);
  if (filter.exceptAccount) add("(o.merchant_id <> ? OR o.gateway_url <> ?)", filter.exceptAccount.merchantId, filter.exceptAccount.gatewayUrl);
  if (filter.query) {
    const like = `%${filter.query.replace(/[\\%_]/g, "\\$&")}%`;
    add(
      "(o.order_no = ? OR o.trade_no = ? OR o.manual_trade_no = ? OR u.name LIKE ? ESCAPE '\\' OR u.email LIKE ? ESCAPE '\\')",
      filter.query, filter.query, filter.query, like, like,
    );
  }
  const from = `FROM recharge_orders o LEFT JOIN users u ON u.id = o.user_id ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}`;
  const totals = database
    .prepare(
      `
      SELECT COUNT(*) AS total,
        COALESCE(SUM(o.status = 'paid'), 0) AS count,
        COALESCE(SUM(CASE WHEN o.status = 'paid' THEN o.amount_fen END), 0) AS amountFen,
        COALESCE(SUM(CASE WHEN o.status = 'paid' THEN o.credits END), 0) AS credits
      ${from}
    `,
    )
    .get(...params) as { total: number; count: number; amountFen: number; credits: number };
  const orders = database
    .prepare(`SELECT o.*, u.name AS user_name, u.email AS user_email ${from} ORDER BY o.created_at DESC, o.rowid DESC LIMIT ? OFFSET ?`)
    .all(...params, filter.pageSize, (filter.page - 1) * filter.pageSize) as unknown as RechargeOrderWithUser[];
  return { orders, total: totals.total, paid: { count: totals.count, amountFen: totals.amountFen, credits: totals.credits } };
}

// ---- 查单名额 ----

export interface QueryLimits {
  /** 全站同时进行的查单 */
  concurrent: number;
  /** 以下两项只限制用户，不限制管理员 */
  perUserPerMinute?: number;
  perOrderIntervalMs?: number;
}

/** 占用一个查单名额，返回名额 id；超过任何一项限制时返回 null。管理员核对时 userId 为 null，不计入用户的次数，次数另外限制 */
export function claimQuery(database: DatabaseSync, input: { userId: string | null; orderNo: string; now: string; limits: QueryLimits }): string | null {
  const { limits, now, orderNo, userId } = input;
  const count = (condition: string, ...params: string[]): number =>
    (database.prepare(`SELECT COUNT(*) AS count FROM recharge_queries WHERE ${condition}`).get(...params) as { count: number }).count;
  if (
    count("finished_at IS NULL AND started_at > ?", before(now, queryLeaseMs)) >= limits.concurrent ||
    (limits.perUserPerMinute !== undefined && count("user_id = ? AND started_at > ?", userId ?? "", before(now, 60_000)) >= limits.perUserPerMinute) ||
    (limits.perOrderIntervalMs !== undefined && count("order_no = ? AND user_id IS NOT NULL AND started_at > ?", orderNo, before(now, limits.perOrderIntervalMs)) > 0)
  ) {
    return null;
  }
  const id = createId("rqy");
  database.prepare("DELETE FROM recharge_queries WHERE started_at < ?").run(before(now, 3_600_000));
  database.prepare("INSERT INTO recharge_queries (id, user_id, order_no, started_at) VALUES (?, ?, ?, ?)").run(id, userId, orderNo, now);
  return id;
}

export function finishQuery(database: DatabaseSync, id: string, now: string): void {
  database.prepare("UPDATE recharge_queries SET finished_at = ? WHERE id = ?").run(now, id);
}

// ---- 异常通知 ----

/** 平台或任何人发来的文字：去掉控制字符并限制长度 */
export function clip(value: string, length = 64): string {
  return value.replace(/\p{C}/gu, "").slice(0, length);
}

export interface EventInput {
  reason: RechargeEventReason;
  source: RechargeSource;
  verified: boolean;
  /** 订单在本站存在时，下单的用户 */
  userId: string | null;
  orderNo: string;
  tradeNo: string;
  amount: string;
  merchantId: string;
  tradeStatus: string;
  relatedOrderNo?: string | null;
  otherTradeNo?: string | null;
  detail?: string;
  /** 无法识别的请求体的格式：同一种格式只算一条 */
  bodyFormat?: string;
}

function fingerprintOf(event: EventInput): string {
  // 伪造的内容可以随意变化，同一笔订单只算一条
  const parts = event.verified
    ? [event.reason, event.orderNo, event.tradeNo, event.amount, event.merchantId, event.tradeStatus]
    : event.userId
      ? [event.reason, event.orderNo]
      : [event.reason, event.orderNo, event.tradeNo, event.amount, event.merchantId, event.tradeStatus, event.bodyFormat ?? ""];
  return crypto.createHash("sha256").update(JSON.stringify([event.verified, ...parts.map((part) => clip(part))])).digest("hex");
}

/** 只读：针对真实订单的验签失败记录，这个用户在一分钟内是否已经写得够多。已标记处理的记录因内容变化而重新打开，也受此限制 */
export function isUnverifiedQuotaUsed(database: DatabaseSync, userId: string, now: string): boolean {
  const { count } = database
    .prepare("SELECT COUNT(*) AS count FROM recharge_events WHERE category = 'action' AND verified = 0 AND user_id = ? AND last_seen_at > ?")
    .get(userId, before(now, 60_000)) as { count: number };
  return count >= maxUnverifiedWritesPerMinute;
}

/**
 * 平台确认到账后，这笔订单之前验签失败的记录，以及对同一笔交易的否认，都已经没有意义：留着会让管理员以为密钥填错了，或去处理不存在的问题。
 * 平台签过名的其他记录保留。
 */
export function clearSettledEvents(database: DatabaseSync, orderNo: string, tradeNo: string): void {
  database
    .prepare("DELETE FROM recharge_events WHERE order_no = ? AND resolved_at IS NULL AND (verified = 0 OR (reason = 'platform_denied' AND trade_no = ? COLLATE NOCASE))")
    .run(orderNo, clip(tradeNo));
}

/** 担保入账没有经过平台，密钥是否正确仍然未知，只清除“属于更换前的账户”这一种：担保的就是那笔付款 */
export function clearPreviousAccountEvents(database: DatabaseSync, orderNo: string): void {
  database.prepare("DELETE FROM recharge_events WHERE order_no = ? AND reason = 'merchant_changed' AND resolved_at IS NULL").run(orderNo);
}

/** 只读：这笔交易有没有某一种记录，包括已标记处理的 */
export function hasEvent(database: DatabaseSync, reason: RechargeEventReason, orderNo: string, tradeNo: string): boolean {
  return database.prepare("SELECT 1 FROM recharge_events WHERE order_no = ? AND trade_no = ? AND reason = ? LIMIT 1").get(orderNo, clip(tradeNo), reason) !== undefined;
}

/** 平台确认了这个交易号，它就是到账的那一笔：之前把它当成另一笔付款的记录不再成立 */
export function clearDuplicateEvent(database: DatabaseSync, orderNo: string, tradeNo: string): void {
  database
    .prepare("DELETE FROM recharge_events WHERE order_no = ? AND reason = 'duplicate_payment' AND trade_no = ? COLLATE NOCASE AND resolved_at IS NULL")
    .run(orderNo, clip(tradeNo));
}

/** 只读：这笔订单出现过的交易号，来自“付了两次”和“需要比对”的记录，包括已标记处理的 */
export function listTradeNumbers(database: DatabaseSync, orderNo: string): string[] {
  const rows = database
    .prepare("SELECT trade_no, other_trade_no FROM recharge_events WHERE order_no = ? AND reason IN ('duplicate_payment', 'manual_trade_mismatch') ORDER BY first_seen_at, rowid")
    .all(orderNo) as Array<{ trade_no: string; other_trade_no: string | null }>;
  return rows.flatMap((row) => [row.other_trade_no ?? "", row.trade_no]).filter(Boolean);
}

/** 只读：平台查单时对这笔订单的否认，不论是哪个交易号，包括已标记处理的，最近的在前 */
export function listDenials(database: DatabaseSync, orderNo: string): Array<Pick<RechargeEventRow, "trade_no" | "detail" | "last_seen_at">> {
  return database
    .prepare("SELECT trade_no, detail, last_seen_at FROM recharge_events WHERE order_no = ? AND reason = 'platform_denied' ORDER BY last_seen_at DESC, rowid DESC")
    .all(orderNo) as unknown as Array<Pick<RechargeEventRow, "trade_no" | "detail" | "last_seen_at">>;
}

/** 只读：相同的记录刚写过，不需要再写。重放同一个通知因此不会反复占用写锁 */
export function isEventFresh(database: DatabaseSync, event: EventInput, now: string): boolean {
  const row = database.prepare("SELECT last_seen_at FROM recharge_events WHERE fingerprint = ?").get(fingerprintOf(event)) as { last_seen_at: string } | undefined;
  return row !== undefined && row.last_seen_at > before(now, eventRepeatMs);
}

export function recordEvent(database: DatabaseSync, event: EventInput, now: string): void {
  if (isEventFresh(database, event, now)) {
    return;
  }
  const fingerprint = fingerprintOf(event);
  const category: RechargeEventCategory = rechargeActionReasons.some((reason) => reason === event.reason) ? "action" : "info";
  const verified = event.verified ? 1 : 0;
  database
    .prepare(
      `
      INSERT INTO recharge_events (
        id, fingerprint, category, reason, source, verified, user_id, order_no, trade_no, amount, merchant_id, trade_status, related_order_no, other_trade_no, detail,
        first_seen_at, last_seen_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (fingerprint) DO UPDATE SET count = count + 1, last_seen_at = excluded.last_seen_at,
        -- 验签失败的每笔订单只有一条，保留最近一次的内容。交易号变了说明不是同一件事，需要重新处理
        resolved_at = CASE WHEN trade_no = excluded.trade_no THEN resolved_at END,
        trade_no = excluded.trade_no, amount = excluded.amount, merchant_id = excluded.merchant_id, trade_status = excluded.trade_status,
        detail = excluded.detail
    `,
    )
    .run(
      `rev_${fingerprint.slice(0, 18)}`, fingerprint, category, event.reason, event.source, verified, event.userId,
      clip(event.orderNo), clip(event.tradeNo), clip(event.amount), clip(event.merchantId), clip(event.tradeStatus), event.relatedOrderNo ?? null, event.otherTradeNo ?? null,
      event.detail ? clip(event.detail, 300) : null, now, now,
    );
  if (category === "action" && event.verified) {
    return;
  }
  const keep = (limit: number, condition: string, ...params: string[]): void => {
    database
      .prepare(
        `DELETE FROM recharge_events WHERE id IN (
          SELECT id FROM recharge_events WHERE resolved_at IS NULL AND ${condition} ORDER BY last_seen_at DESC, rowid DESC LIMIT -1 OFFSET ?
        )`,
      )
      .run(...params, limit);
  };
  if (category === "info") {
    keep(maxInfoEvents, "category = 'info'");
    return;
  }
  if (event.userId) {
    keep(maxUnverifiedActionsPerUser, "category = 'action' AND verified = 0 AND user_id = ?", event.userId);
  }
  const { total } = database
    .prepare("SELECT COUNT(*) AS total FROM recharge_events WHERE resolved_at IS NULL AND category = 'action' AND verified = 0")
    .get() as { total: number };
  if (total > maxUnverifiedActions) {
    // 先删每个用户较旧的那些，每人最近的一条留到最后：否则几百个账号就能把别人唯一的线索挤掉
    database
      .prepare(
        `
        DELETE FROM recharge_events WHERE id IN (
          SELECT id FROM (
            SELECT id, last_seen_at, ROW_NUMBER() OVER (PARTITION BY user_id ORDER BY last_seen_at DESC, rowid DESC) AS position
            FROM recharge_events WHERE resolved_at IS NULL AND category = 'action' AND verified = 0
          ) ORDER BY position, last_seen_at DESC LIMIT -1 OFFSET ?
        )
      `,
      )
      .run(maxUnverifiedActions);
  }
}

export function listEvents(
  database: DatabaseSync,
  filter: { category: RechargeEventCategory | null; status: "open" | "resolved" | null; page: number; pageSize: number },
): { events: RechargeEventRow[]; total: number; actionTotal: number } {
  const where = [
    filter.category ? `e.category = '${filter.category}'` : "",
    filter.status ? `e.resolved_at IS ${filter.status === "open" ? "" : "NOT"} NULL` : "",
  ].filter(Boolean).join(" AND ") || "1 = 1";
  const count = (condition: string): number => (database.prepare(`SELECT COUNT(*) AS total FROM recharge_events e WHERE ${condition}`).get() as { total: number }).total;
  // 没处理的、需要处理的在前；其中平台签名过、无法伪造的又在前
  const events = database
    .prepare(
      `
      SELECT e.*, u.name AS user_name, u.email AS user_email
      FROM recharge_events e LEFT JOIN users u ON u.id = e.user_id
      WHERE ${where}
      ORDER BY e.resolved_at IS NULL DESC, e.category = 'action' DESC, e.verified DESC, e.last_seen_at DESC, e.rowid DESC LIMIT ? OFFSET ?
    `,
    )
    .all(filter.pageSize, (filter.page - 1) * filter.pageSize) as unknown as RechargeEventRow[];
  return { events, total: count(where), actionTotal: count("e.category = 'action' AND e.resolved_at IS NULL") };
}

export function readEvent(database: DatabaseSync, id: string): RechargeEventRow | null {
  const row = database
    .prepare("SELECT e.*, u.name AS user_name, u.email AS user_email FROM recharge_events e LEFT JOIN users u ON u.id = e.user_id WHERE e.id = ?")
    .get(id) as RechargeEventRow | undefined;
  return row ?? null;
}

/** 已经处理过的保留第一次的处理人和备注 */
export function resolveEvent(database: DatabaseSync, id: string, input: { actor: Person; note: string; now: string }): void {
  database
    .prepare("UPDATE recharge_events SET resolved_at = ?, resolve_note = ?, resolver_id = ?, resolver_name = ?, resolver_email = ? WHERE id = ? AND resolved_at IS NULL")
    .run(input.now, input.note, input.actor.id, input.actor.name, input.actor.email, id);
}

/** 有多少笔真实订单在某个时间之后收到过验签失败的通知 */
export function countSignatureFailures(database: DatabaseSync, since: string): number {
  const row = database
    .prepare("SELECT COUNT(*) AS count FROM recharge_events WHERE reason = 'order_bad_signature' AND resolved_at IS NULL AND last_seen_at > ?")
    .get(since) as { count: number };
  return row.count;
}

// ---- 设置修改记录 ----

export type SettingChange = RechargeSettingChange["changes"][number];

export function insertSettingChange(
  database: DatabaseSync,
  input: { actor: Person; accountChanged: boolean; sensitive: boolean; changes: SettingChange[]; now: string },
): void {
  database
    .prepare(
      "INSERT INTO recharge_setting_changes (id, actor_id, actor_name, actor_email, account_changed, sensitive, changes_json, changed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
    )
    .run(createId("rsc"), input.actor.id, input.actor.name, input.actor.email, input.accountChanged ? 1 : 0, input.sensitive ? 1 : 0, JSON.stringify(input.changes), input.now);
}

/** onlySensitive 只列出涉及开启状态、网关、商户号或密钥的修改 */
export function listSettingChanges(
  database: DatabaseSync,
  { onlySensitive, page, pageSize }: { onlySensitive: boolean; page: number; pageSize: number },
): { changes: RechargeSettingChange[]; total: number } {
  const from = `FROM recharge_setting_changes ${onlySensitive ? "WHERE sensitive = 1" : ""}`;
  const { total } = database.prepare(`SELECT COUNT(*) AS total ${from}`).get() as { total: number };
  const rows = database
    .prepare(`SELECT * ${from} ORDER BY changed_at DESC, rowid DESC LIMIT ? OFFSET ?`)
    .all(pageSize, (page - 1) * pageSize) as Array<{ id: string; actor_id: string; actor_name: string; actor_email: string; changes_json: string; changed_at: string }>;
  return {
    total,
    changes: rows.map((row) => ({
      id: row.id,
      changedAt: row.changed_at,
      actorId: row.actor_id,
      actorName: row.actor_name,
      actorEmail: row.actor_email,
      changes: JSON.parse(row.changes_json) as SettingChange[],
    })),
  };
}

/** 最近一次修改网关、商户号或密钥的时间 */
export function lastAccountChange(database: DatabaseSync): string | null {
  const row = database.prepare("SELECT MAX(changed_at) AS at FROM recharge_setting_changes WHERE account_changed = 1").get() as { at: string | null };
  return row.at;
}
