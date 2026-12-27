// 积分账本：额度与余额的预扣、结算、退款和人工调整。
//
// credit_ledger 是唯一的事实来源：
//   - 本月已用额度 = 该月 consume / refund / adjustment 的 allowance_delta 之和取反；
//   - 任务的净扣费 = 该任务所有流水之和取反；
//   - users.credit_balance 是余额流水的累计值，与流水在同一事务里更新。
//
// 所有写操作都要求调用方已开启事务。这里不引用 lib/db.ts，避免循环依赖。
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

export const creditEntryTypes = ["consume", "refund", "topup", "adjustment", "monthly_reset"] as const;
export type CreditEntryType = (typeof creditEntryTypes)[number];

export interface UserFunds {
  /** null 表示不限额度 */
  monthlyAllowance: number | null;
  allowanceUsed: number;
  allowanceLeft: number | null;
  balance: number;
  /** 当前最多可用；null 表示不限 */
  available: number | null;
}

export class CreditError extends Error {
  status: number;
  /** 供界面区分原因 */
  publicCode?: string;

  constructor(message: string, status: number, publicCode?: string) {
    super(message);
    this.status = status;
    this.publicCode = publicCode;
  }
}

/** 额度按服务器本地时间的自然月计算 */
export function creditMonth(date = new Date()): string {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
}

export function createCreditSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS credit_ledger (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      task_id TEXT,
      type TEXT NOT NULL CHECK (type IN ('consume', 'refund', 'topup', 'adjustment', 'monthly_reset')),
      allowance_delta INTEGER NOT NULL DEFAULT 0,
      balance_delta INTEGER NOT NULL DEFAULT 0,
      balance_after INTEGER NOT NULL DEFAULT 0,
      allowance_month TEXT NOT NULL,
      note TEXT NOT NULL DEFAULT '',
      actor_user_id TEXT,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_credit_ledger_user ON credit_ledger (user_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_credit_ledger_month ON credit_ledger (user_id, allowance_month);
    CREATE INDEX IF NOT EXISTS idx_credit_ledger_task ON credit_ledger (task_id);
    CREATE INDEX IF NOT EXISTS idx_credit_ledger_created ON credit_ledger (created_at);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_credit_ledger_reset
      ON credit_ledger (user_id, allowance_month) WHERE type = 'monthly_reset';
  `);
}

export function readFunds(database: DatabaseSync, userId: string, month = creditMonth()): UserFunds {
  const row = database
    .prepare(
      `
      SELECT
        u.credit_balance AS balance,
        COALESCE(u.monthly_quota, g.monthly_quota) AS allowance,
        (SELECT -COALESCE(SUM(allowance_delta), 0) FROM credit_ledger WHERE user_id = u.id AND allowance_month = ?) AS used
      FROM users u
      LEFT JOIN user_groups g ON g.id = u.group_id
      WHERE u.id = ?
    `,
    )
    .get(month, userId) as { balance: number; allowance: number | null; used: number } | undefined;
  if (!row) {
    return { monthlyAllowance: 0, allowanceUsed: 0, allowanceLeft: 0, balance: 0, available: 0 };
  }
  const allowanceLeft = row.allowance === null ? null : Math.max(0, row.allowance - row.used);
  return {
    monthlyAllowance: row.allowance,
    allowanceUsed: row.used,
    allowanceLeft,
    balance: row.balance,
    available: allowanceLeft === null ? null : allowanceLeft + row.balance,
  };
}

interface EntryInput {
  userId: string;
  taskId?: string | null;
  type: CreditEntryType;
  allowanceDelta?: number;
  balanceDelta?: number;
  month?: string;
  note?: string;
  actorId?: string | null;
  /** 自助充值的订单号；唯一索引保证一笔订单只入账一次 */
  rechargeOrderNo?: string | null;
  /** 兑换的卡密；唯一索引保证同一个用户对同一张只入账一次 */
  redeemCodeId?: string | null;
}

export function insertEntry(database: DatabaseSync, input: EntryInput): void {
  const balanceDelta = input.balanceDelta ?? 0;
  if (balanceDelta !== 0) {
    database.prepare("UPDATE users SET credit_balance = credit_balance + ? WHERE id = ?").run(balanceDelta, input.userId);
  }
  const user = database.prepare("SELECT credit_balance AS balance FROM users WHERE id = ?").get(input.userId) as
    | { balance: number }
    | undefined;
  database
    .prepare(
      `
      INSERT INTO credit_ledger (
        id, user_id, task_id, type, allowance_delta, balance_delta, balance_after, allowance_month, note, actor_user_id, recharge_order_no, redeem_code_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    )
    .run(
      `led_${crypto.randomUUID().replaceAll("-", "").slice(0, 18)}`,
      input.userId,
      input.taskId ?? null,
      input.type,
      input.allowanceDelta ?? 0,
      balanceDelta,
      user?.balance ?? 0,
      input.month ?? creditMonth(),
      input.note ?? "",
      input.actorId ?? null,
      input.rechargeOrderNo ?? null,
      input.redeemCodeId ?? null,
      new Date().toISOString(),
    );
}

/** 先用本月额度，再用余额 */
function consume(database: DatabaseSync, userId: string, taskId: string, amount: number, note: string): void {
  const funds = readFunds(database, userId);
  const fromAllowance = funds.allowanceLeft === null ? amount : Math.min(amount, funds.allowanceLeft);
  insertEntry(database, {
    userId, taskId, type: "consume", allowanceDelta: -fromAllowance, balanceDelta: -(amount - fromAllowance), note,
  });
}

function netCharge(database: DatabaseSync, taskId: string): { allowance: number; balance: number; month: string } {
  const row = database
    .prepare(
      `
      SELECT -COALESCE(SUM(allowance_delta), 0) AS allowance, -COALESCE(SUM(balance_delta), 0) AS balance,
        MIN(allowance_month) AS month
      FROM credit_ledger WHERE task_id = ?
    `,
    )
    .get(taskId) as { allowance: number; balance: number; month: string | null };
  return { allowance: row.allowance, balance: row.balance, month: row.month ?? creditMonth() };
}

/** 资金不足。用户可以自己充值（在线支付或兑换卡密）时引导他充值，否则联系管理员 */
export function insufficientFunds(funds: UserFunds, amount: number, unit: string, rechargeEnabled: boolean): CreditError {
  const advice = rechargeEnabled ? "请充值后再试" : "请联系管理员充值或调整额度";
  return new CreditError(
    `${unit}不足：本次需要 ${amount}，本月额度剩余 ${funds.allowanceLeft ?? 0}，余额 ${funds.balance}。${advice}`,
    402,
    "insufficient_funds",
  );
}

/** 创建任务时预扣；资金不足抛出 402 */
export function reserveTaskCredits(
  database: DatabaseSync,
  input: { userId: string; taskId: string; amount: number; unit: string; rechargeEnabled: boolean },
): void {
  if (input.amount <= 0) {
    return;
  }
  recordMonthlyReset(database, input.userId);
  const funds = readFunds(database, input.userId);
  if (funds.available !== null && funds.available < input.amount) {
    throw insufficientFunds(funds, input.amount, input.unit, input.rechargeEnabled);
  }
  consume(database, input.userId, input.taskId, input.amount, "生成任务");
}

/**
 * 把任务的净扣费降到 amount，返回实际扣费。重复调用结果不变。
 * 只退不补：预扣金额是用户确认过的价格，也是上限。
 * 先退余额，再退额度（与扣费顺序相反），额度退回原来的月份。
 */
export function settleTaskCredits(
  database: DatabaseSync,
  input: { userId: string; taskId: string; amount: number; note: string },
): number {
  const charged = netCharge(database, input.taskId);
  const current = charged.allowance + charged.balance;
  if (input.amount >= current) {
    return current;
  }
  const refund = current - input.amount;
  const toBalance = Math.min(refund, charged.balance);
  insertEntry(database, {
    userId: input.userId,
    taskId: input.taskId,
    type: "refund",
    allowanceDelta: refund - toBalance,
    balanceDelta: toBalance,
    month: charged.month,
    note: input.note,
  });
  return input.amount;
}

/** 只读：备注带有 text 的人工调整，按时间先后。自助充值到账的流水不算。userId 为空时查所有用户 */
export function listAdjustments(database: DatabaseSync, text: string, userId: string | null): Array<{ balance_delta: number; note: string; created_at: string }> {
  return database
    .prepare(
      `
      SELECT balance_delta, note, created_at FROM credit_ledger
      WHERE ${userId === null ? "" : "user_id = ? AND"} type IN ('topup', 'adjustment') AND recharge_order_no IS NULL AND balance_delta <> 0 AND instr(note, ?) > 0
      ORDER BY created_at, rowid
    `,
    )
    .all(...(userId === null ? [text] : [userId, text])) as Array<{ balance_delta: number; note: string; created_at: string }>;
}

/** 管理员充值（正数）或扣减（负数）余额 */
export function adjustBalance(
  database: DatabaseSync,
  input: { userId: string; amount: number; note: string; actorId: string },
): void {
  const { balance } = readFunds(database, input.userId);
  if (balance + input.amount < 0) {
    throw new CreditError(`余额不足以扣减：当前余额 ${balance}`, 400);
  }
  insertEntry(database, {
    userId: input.userId,
    type: input.amount > 0 ? "topup" : "adjustment",
    balanceDelta: input.amount,
    note: input.note,
    actorId: input.actorId,
  });
}

/** 每个用户每月记录一条额度重置流水；重复调用不会重复记录 */
export function recordMonthlyReset(database: DatabaseSync, userId: string, month = creditMonth()): void {
  const exists = database
    .prepare("SELECT 1 FROM credit_ledger WHERE user_id = ? AND allowance_month = ? AND type = 'monthly_reset'")
    .get(userId, month);
  if (exists) {
    return;
  }
  const { monthlyAllowance } = readFunds(database, userId, month);
  insertEntry(database, {
    userId,
    type: "monthly_reset",
    month,
    note: monthlyAllowance === null ? `${month} 额度：不限` : `${month} 额度：${monthlyAllowance}`,
  });
}

export function recordMonthlyResets(database: DatabaseSync): void {
  const users = database
    .prepare(
      `
      SELECT id FROM users WHERE status = 'active' AND id NOT IN (
        SELECT user_id FROM credit_ledger WHERE allowance_month = ? AND type = 'monthly_reset'
      )
    `,
    )
    .all(creditMonth()) as Array<{ id: string }>;
  for (const user of users) {
    recordMonthlyReset(database, user.id);
  }
}

/**
 * 从“每月张数”迁移到“每月积分”，只执行一次。
 * factor 是升级前统一单价折算的积分：张数额度 × factor，模型价格也按同一单价换算，
 * 因此升级后每个用户每月可生成的张数与升级前相同。
 */
export function migrateImageQuotasToCredits(database: DatabaseSync, factor: number, monthStart: string): void {
  database.prepare("UPDATE user_groups SET monthly_quota = monthly_quota * ?").run(factor);
  database.prepare("UPDATE users SET monthly_quota = monthly_quota * ? WHERE monthly_quota IS NOT NULL").run(factor);

  const used = database
    .prepare(
      `
      SELECT t.user_id AS userId, SUM(COALESCE(t.image_count, t.quantity)) AS images
      FROM generation_tasks t INNER JOIN users u ON u.id = t.user_id
      WHERE t.created_at >= ? AND t.status = 'succeeded'
      GROUP BY t.user_id
    `,
    )
    .all(monthStart) as Array<{ userId: string; images: number }>;
  for (const { userId, images } of used) {
    insertEntry(database, {
      userId, type: "adjustment", allowanceDelta: -images * factor, note: `升级为积分前本月已生成 ${images} 张`,
    });
  }

  // 升级时仍在排队或生成的任务：补记预扣，之后与新任务一样结算或退款。
  const active = database
    .prepare(
      `
      SELECT t.id, t.user_id AS userId, t.quantity
      FROM generation_tasks t INNER JOIN users u ON u.id = t.user_id
      WHERE t.status IN ('queued', 'processing')
    `,
    )
    .all() as Array<{ id: string; userId: string; quantity: number }>;
  for (const task of active) {
    insertEntry(database, {
      userId: task.userId, taskId: task.id, type: "consume", allowanceDelta: -task.quantity * factor, note: "生成任务",
    });
    database
      .prepare("UPDATE generation_tasks SET credits_per_image = ?, credits_surcharge = 0, credits_charged = ? WHERE id = ?")
      .run(factor, task.quantity * factor, task.id);
  }
}
