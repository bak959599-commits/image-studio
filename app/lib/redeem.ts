// 卡密兑换：用户兑换，管理员生成、添加、查看、导出和停用。通过接口密钥调用的部分在 lib/redeem-api.ts。
//
// 因为卡密而增加积分只有 redeemCode 一个地方：占用次数、兑换记录和流水在同一个写事务里，要么都成功，要么都不发生。
import { setImmediate as nextTurn } from "node:timers/promises";
import { assertActiveAdmin, assertSeasonedAdmin, confirmPassword } from "./admin-security";
import type { SessionActor } from "./auth";
import { CodedError } from "./coded-error";
import { insertEntry } from "./credit-ledger";
import { atomic, getCreditSettings, getDb, getRedeemSettings, getUserById, getUserFunds, nowIso, setAppSetting } from "./db";
import { describeWeakness, maskCode, normalizeCode, normalizeSearch } from "./redeem-code";
import { findSeries, parseLines } from "./redeem-lines";
import type { ParsedLine } from "./redeem-lines";
import type { AddCodesInput, ChangeCodesInput, ExportCodesInput, GenerateCodesInput, ListCodesInput, UpdateRedeemSettingsInput } from "./redeem-schemas";
import { normalizePurchaseUrl } from "./redeem-settings";
import { redeemHardLimits } from "./redeem-settings";
import type { RedeemSettings } from "./redeem-settings";
import {
  changeCodes, claimUse, findCode, findCodes, findRedemption, findStoppedAndDeleted, groupRefusals, insertBatch, insertLog, insertRedemption, isBroadPrefix, listBatches, listCodeHistory, listCodeIds, listCodeRows, listCodes,
  listLogCodes, listLogs, listManualCodes, listNewKeys, listRedemptions, markExported, readBatch, readLog, statusOf, sumCodes,
} from "./redeem-store";
import type { BatchFilter, CodeFilter, RedeemBatchRow, RedeemCodeDetail, RedeemCodeRow } from "./redeem-store";
import { redeemConfirmKinds } from "./redeem-types";
import type {
  AdminRedeemCode, AdminRedeemSettings, RedeemAlert, RedeemBatch, RedeemCodeStatus, RedeemConfirmKind, RedeemHistory, RedeemLineProblem, RedeemLog, RedeemLogAction, RedeemLogCode, RedeemOptions,
  RedeemRecord, RedeemResult,
} from "./redeem-types";

interface Page {
  page: number;
  pageSize: number;
}

const dayMs = 86_400_000;
export const dayAgo = (): string => new Date(Date.now() - dayMs).toISOString();

export const redeemDisabled = (): CodedError => new CodedError("卡密兑换未开启", 403, "redeem_disabled");

// ---- 用户兑换 ----

export function getRedeemOptions(): RedeemOptions {
  const { description, enabled, purchaseUrl } = getRedeemSettings();
  return enabled ? { enabled, purchaseUrl: purchaseUrl || null, description } : { enabled };
}

/**
 * 不存在、已用完、已停用的说法完全相同，否则可以用来打听哪些卡密是真的。过期的单独说明：它已经不能兑换，
 * 而买家需要知道该去找卖家换。这两种都计入失败次数。
 */
const invalidCode = (): CodedError => new CodedError("卡密无效或已被使用。请检查是否复制完整；仍然不行请联系卖家", 400, "redeem_invalid");
const expiredCode = (): CodedError => new CodedError("这张卡密已过期，请联系卖家", 400, "redeem_expired");
export const isWrongCode = (error: unknown): boolean => error instanceof CodedError && ["redeem_invalid", "redeem_expired"].includes(error.publicCode);

/** 能兑换时返回这张卡密，否则抛出给用户看的原因 */
function assertRedeemable(row: RedeemCodeRow | null, userId: string, now: string): RedeemCodeRow {
  if (!row) {
    throw invalidCode();
  }
  // 自己兑换过的可以如实告诉他：网络中断后重试时，要让人知道上一次已经成功
  const own = findRedemption(getDb(), row.id, userId);
  if (own) {
    throw new CodedError(`你已经兑换过这张卡密，${own.credits} ${getCreditSettings().creditUnit}已经到账，每个账号只能兑换一次`, 409, "already_redeemed");
  }
  const status = statusOf(row, now);
  if (status !== "active") {
    throw status === "expired" ? expiredCode() : invalidCode();
  }
  return row;
}

export function redeemCode(userId: string, input: string): RedeemResult {
  const code = normalizeCode(input);
  if (!code) {
    throw new CodedError("卡密格式不正确：只有字母和数字，请只粘贴卡密本身，不要带上其他文字", 400, "redeem_format");
  }
  // 先只读判断：随便输入的卡密不会占用写锁；能兑换时在事务里重新判断一次
  assertRedeemable(findCode(getDb(), code), userId, nowIso());
  return atomic((database) => {
    const now = nowIso();
    // 读取请求体期间账号可能已被删除或禁用：不能白白用掉卡密
    if (getUserById(userId)?.status !== "active") {
      throw new CodedError("请先登录", 401, "login_required");
    }
    const row = assertRedeemable(findCode(database, code), userId, now);
    if (!claimUse(database, row.id, now)) {
      throw invalidCode();
    }
    insertRedemption(database, { codeId: row.id, userId, credits: row.credits, now });
    // 用户能看到这条说明，只写部分字符；备注和批次只有管理员能看
    insertEntry(database, { userId, type: "topup", balanceDelta: row.credits, note: `卡密兑换 ${maskCode(code)}`, redeemCodeId: row.id });
    return { credits: row.credits, balance: getUserFunds(userId).balance, code: maskCode(code), redeemedAt: now };
  });
}

/**
 * 同一来源被别人用完了失败次数时，这一张仍可放行：它是系统随机生成的，猜不出来，并且现在就能兑换（或本人已经兑换过，要让断网重试的人看到结果）。
 * 手动添加的可能是短卡密，即使有效也不放行，否则换着账号就能一直猜。
 */
export function isBeyondGuessing(userId: string, input: string): boolean {
  const code = normalizeCode(input);
  const row = code ? findCode(getDb(), code) : null;
  return row !== null && row.source !== "manual" && (statusOf(row, nowIso()) === "active" || findRedemption(getDb(), row.id, userId) !== null);
}

/** 全站失败很多次时由兑换接口调用 */
export function recordGuessing(failures: number): void {
  atomic((database) => insertLog(database, { action: "guessing", actor: { name: "", email: null }, quantity: failures, detail: `一小时内兑换失败达到 ${failures} 次`, now: nowIso() }));
}

// ---- 设置 ----

const alertKinds: Record<string, RedeemAlert["kind"]> = {
  daily_limit_exceeded: "key_limit", call_limit_exceeded: "key_limit", ip_not_allowed: "key_ip", invalid_api_key: "key_unknown", request_id_conflict: "key_replay", request_id_expired: "key_replay",
  request_id_locked: "key_replay",
};
const newKeyDays = 7;

function listAlerts(): RedeemAlert[] {
  const database = getDb();
  const since = dayAgo();
  const guessing = listLogs(database, { action: "guessing", page: 1, pageSize: 24 }).logs.filter((log) => log.created_at > since);
  const refusals = new Map<string, RedeemAlert>();
  for (const { at, count, error, keyName } of groupRefusals(database, since, Object.keys(alertKinds))) {
    const kind = alertKinds[error];
    const existing = refusals.get(`${kind} ${keyName}`);
    refusals.set(`${kind} ${keyName}`, { kind, keyName, createdBy: null, count: count + (existing?.count ?? 0), at: existing && existing.at > at ? existing.at : at });
  }
  return [
    ...(guessing.length > 0 ? [{ kind: "guessing" as const, keyName: null, createdBy: null, count: guessing.length, at: guessing[0].created_at }] : []),
    ...refusals.values(),
    ...listNewKeys(database, new Date(Date.now() - newKeyDays * dayMs).toISOString()).map((key) => ({ kind: "key_created" as const, keyName: key.name, createdBy: key.creator_email, count: 1, at: key.created_at })),
  ];
}

export const getAdminRedeemSettings = (): AdminRedeemSettings => ({ ...getRedeemSettings(), alerts: listAlerts() });

function mergeSettings(current: RedeemSettings, input: UpdateRedeemSettingsInput): RedeemSettings {
  const { purchaseUrl } = input;
  const url = purchaseUrl === undefined ? current.purchaseUrl : purchaseUrl === "" ? "" : normalizePurchaseUrl(purchaseUrl);
  if (url === null) {
    throw new CodedError("购买链接必须是 http(s) 地址，不能带账号密码，例如 https://shop.example.com/abc", 400, "invalid_settings");
  }
  return {
    enabled: input.enabled ?? current.enabled,
    purchaseUrl: url,
    description: input.description ?? current.description,
    maxQuantity: input.maxQuantity ?? current.maxQuantity,
    maxCreditsPerCode: input.maxCreditsPerCode ?? current.maxCreditsPerCode,
  };
}

/**
 * 用户照着购买链接和它旁边的说明去付钱，写上新的内容与更换收款账户一样要确认密码：只管链接的话，把“加微信购买”写进说明也是一样的。
 * 清空只会让用户买不到，是止损，不需要。
 */
const needsPassword = (before: RedeemSettings, after: RedeemSettings): boolean =>
  (["purchaseUrl", "description"] as const).some((field) => after[field] !== "" && after[field] !== before[field]);

const settingLabels: Record<keyof RedeemSettings, string> = { enabled: "是否开启", purchaseUrl: "购买链接", description: "说明", maxQuantity: "单次张数上限", maxCreditsPerCode: "单张上限" };

export async function updateRedeemSettings(session: SessionActor, input: UpdateRedeemSettingsInput): Promise<AdminRedeemSettings> {
  const before = getRedeemSettings();
  if (needsPassword(before, mergeSettings(before, input))) {
    assertSeasonedAdmin(session.id);
    await confirmPassword(session, input.currentPassword);
  }
  atomic((database) => {
    const { email, name } = assertActiveAdmin(session.id);
    const current = getRedeemSettings();
    const next = mergeSettings(current, input);
    if (needsPassword(current, next) && JSON.stringify(current) !== JSON.stringify(before)) {
      throw new CodedError("设置刚刚被其他人修改，请刷新后重试", 409, "settings_conflict");
    }
    const changed = (Object.keys(settingLabels) as Array<keyof RedeemSettings>).filter((field) => current[field] !== next[field]);
    if (changed.length === 0) {
      return;
    }
    setAppSetting("redeem_settings", JSON.stringify(next));
    const show = (value: string | number | boolean): string => (typeof value === "boolean" ? (value ? "开启" : "关闭") : String(value) || "（空）");
    const detail = changed.map((field) => `${settingLabels[field]}：${show(current[field])} → ${show(next[field])}`).join("；");
    insertLog(database, { action: "settings", actor: { name, email }, detail: detail.slice(0, 1_500), now: nowIso() });
  });
  return getAdminRedeemSettings();
}

// ---- 生成和添加 ----

/** 单张积分和张数不能超过设置里的上限 */
export function assertWithinLimits({ credits, quantity }: { credits: number; quantity: number }): void {
  const { maxCreditsPerCode, maxQuantity } = getRedeemSettings();
  if (quantity > maxQuantity) {
    throw new CodedError(`一次最多 ${maxQuantity} 张，可以在设置里修改`, 400, "too_many_codes");
  }
  if (credits > maxCreditsPerCode) {
    throw new CodedError(`一张最多 ${maxCreditsPerCode} ${getCreditSettings().creditUnit}，可以在设置里修改`, 400, "too_many_credits");
  }
}

/** 一批合计（积分 × 次数 × 张数）的上限 */
function assertBatchTotal(total: number): void {
  if (total > redeemHardLimits.creditsPerBatch) {
    throw new CodedError(`一批合计最多 ${redeemHardLimits.creditsPerBatch} ${getCreditSettings().creditUnit}（积分 × 次数 × 张数），请分批或减少次数`, 400, "too_many_credits");
  }
}

export function assertFuture(expiresAt: string | null): void {
  if (expiresAt !== null && expiresAt <= nowIso()) {
    throw new CodedError("有效期必须在现在之后", 400, "invalid_expiry");
  }
}

const createdBatch = (batchId: string): RedeemBatch => toBatch(readBatch(getDb(), batchId) as RedeemBatchRow);

/** 不返回卡密本身：只有导出接口把后台生成的卡密交出去，并同时记下时间，这样才分得清哪些还没有拿去卖 */
export function generateCodes(adminId: string, input: GenerateCodesInput): RedeemBatch {
  assertWithinLimits(input);
  assertBatchTotal(input.credits * input.maxUses * input.quantity);
  assertFuture(input.expiresAt);
  const batchId = atomic((database) => {
    const actor = assertActiveAdmin(adminId);
    const { credits, expiresAt, maxUses, note, prefix, quantity } = input;
    const now = nowIso();
    const id = insertBatch(database, { source: "generated", note, maxUses, expiresAt, actor, now }, Array.from({ length: quantity }, () => ({ credits })), prefix);
    insertLog(database, { action: "generated", actor, batchId: id, quantity, credits: credits * maxUses * quantity, detail: note, now });
    return id;
  });
  return createdBatch(batchId);
}

type ProblemCounts = Partial<Record<RedeemLineProblem["kind"], number>>;
const shownProblems = 100;

/** 手动添加时有的行有问题。一行都没有保存 */
export class LineProblemsError extends CodedError {
  /** 每种问题各有多少 */
  readonly counts: ProblemCounts = {};
  /** 最多 100 条，按行号排序 */
  readonly problems: RedeemLineProblem[];

  /** problems 按重要程度排好：超过 100 条时，先保证必须改的列得出来 */
  constructor(message: string, status: number, publicCode: string, problems: RedeemLineProblem[]) {
    super(message, status, publicCode);
    for (const { kind } of problems) this.counts[kind] = (this.counts[kind] ?? 0) + 1;
    this.problems = problems.slice(0, shownProblems).sort((left, right) => left.line - right.line);
  }
}

const isConfirmKind = (kind: RedeemLineProblem["kind"]): kind is RedeemConfirmKind => (redeemConfirmKinds as readonly string[]).includes(kind);
const confirmedLabels: Record<RedeemConfirmKind, string> = { reused: "停用过又删除的", unclear: "末尾像积分的", weak: "容易被猜到的" };

/** 重复的、不能再用的，以及需要管理员确认的。只读。inSeries 是与其他卡密只有几位不同的 */
function inspectLines(lines: ParsedLine[], inSeries: Set<string>): RedeemLineProblem[] {
  const codes = lines.map(({ code }) => code);
  const existing = findCodes(getDb(), codes);
  // 单独停用多半是给买家退了款。删除之后再添加同一个码，退了款的人手里的又能兑换
  const stopped = findStoppedAndDeleted(getDb(), codes);
  const firstLine = new Map<string, number>();
  return lines.flatMap(({ code, line, tail }): RedeemLineProblem[] => {
    const repeated = firstLine.get(code);
    if (repeated !== undefined) {
      return [{ line, kind: "repeated", message: `与第 ${repeated} 行相同（不区分大小写，忽略空格和短横线）` }];
    }
    firstLine.set(code, line);
    const saved = existing.get(code);
    if (saved) {
      return [{ line, kind: "exists", message: saved.voided_at === null ? "已经添加过" : "这个码已经作废，不能再用，请换一个" }];
    }
    const problems: RedeemLineProblem[] = [];
    const reason = stopped.get(code);
    if (reason !== undefined) {
      problems.push({ line, kind: "reused", message: `这个码以前停用过（${reason || "没有写原因"}），之后被删除。拿到过它的人又能兑换` });
    }
    if (tail) {
      problems.push({ line, kind: "unclear", message: `末尾的 ${tail} 会算作卡密的一部分。如果它是积分，请写成“卡密,${tail}”` });
    }
    const weakness = inSeries.has(code) ? "与其他卡密只有几位不同，买到一张就能猜出别的" : describeWeakness(code);
    if (weakness) {
      problems.push({ line, kind: "weak", message: `容易被猜到：${weakness}` });
    }
    return problems;
  });
}

export async function addCodes(adminId: string, input: AddCodesInput): Promise<RedeemBatch> {
  assertFuture(input.expiresAt);
  const { lines, problems: malformed } = parseLines(input.text, input.credits, getRedeemSettings().maxCreditsPerCode);
  if (lines.length + malformed.length === 0) {
    throw new CodedError("请填写卡密，每行一张", 400, "no_codes");
  }
  assertWithinLimits({ credits: 1, quantity: lines.length + malformed.length });
  const total = lines.reduce((sum, item) => sum + item.credits, 0) * input.maxUses;
  assertBatchTotal(total);
  // 与以前添加的比较要算一会儿，放在写事务之外；重复的在事务里再查，不会因为期间的变化而漏掉
  const codes = lines.map(({ code }) => code);
  const inSeries = await findSeries(codes, listManualCodes(getDb(), [...new Set(codes.map((code) => code.length))]));
  const batchId = atomic((database) => {
    const actor = assertActiveAdmin(adminId);
    const problems = [...malformed, ...inspectLines(lines, inSeries)];
    const serious = problems.filter(({ kind }) => !isConfirmKind(kind));
    const questions = redeemConfirmKinds.flatMap((kind) => problems.filter((problem) => problem.kind === kind));
    if (serious.length > 0) {
      throw new LineProblemsError(`有 ${serious.length} 行不能添加，一张都没有保存`, 400, "invalid_lines", [...serious, ...questions]);
    }
    const open = questions.filter(({ kind }) => !input.confirm.includes(kind as RedeemConfirmKind));
    if (open.length > 0) {
      throw new LineProblemsError(
        `有 ${new Set(open.map(({ line }) => line)).size} 行需要确认，一张都没有保存。容易被猜到的建议改用后台生成的卡密；确定没有问题的，请确认后再提交`, 409, "needs_confirmation", open,
      );
    }
    const now = nowIso();
    const { expiresAt, maxUses, note } = input;
    const id = insertBatch(database, { source: "manual", note, maxUses, expiresAt, actor, now }, lines);
    const confirmed = redeemConfirmKinds.flatMap((kind) => {
      const count = questions.filter((problem) => problem.kind === kind).length;
      return count > 0 ? [`${confirmedLabels[kind]} ${count} 张`] : [];
    });
    insertLog(database, {
      action: "added", actor, batchId: id, quantity: lines.length, credits: total, detail: [note, confirmed.length > 0 ? `管理员已确认：${confirmed.join("、")}` : ""].filter(Boolean).join("；"), now,
    });
    return id;
  });
  return createdBatch(batchId);
}

// ---- 查看 ----

function toCode(row: RedeemCodeDetail, now: string): AdminRedeemCode {
  return {
    id: row.id,
    code: row.display,
    batchId: row.batch_id,
    source: row.source,
    keyId: row.key_id,
    note: row.note,
    credits: row.credits,
    maxUses: row.max_uses,
    usedCount: row.used_count,
    status: statusOf(row, now),
    expiresAt: row.expires_at,
    disabledAt: row.disabled_at,
    disabledScope: row.disabled_scope,
    voidedAt: row.voided_at,
    disableReason: row.disable_reason,
    exportedAt: row.exported_at,
    createdAt: row.created_at,
    createdBy: row.created_by,
    lastRedemption:
      row.last_user_id === null
        ? null
        : { userId: row.last_user_id, userName: row.last_name, userEmail: row.last_email, credits: row.last_credits ?? 0, redeemedAt: row.last_at ?? "" },
  };
}

function toBatch(row: RedeemBatchRow): RedeemBatch {
  return {
    id: row.id,
    source: row.source,
    note: row.note,
    credits: row.credits,
    maxUses: row.max_uses,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    createdBy: row.actor_name,
    createdByEmail: row.actor_email,
    keyId: row.api_key_id,
    requestId: row.request_id,
    quantity: row.quantity,
    totalCredits: row.total_credits,
    current: sumCodes(getDb(), { batchId: row.id, now: nowIso() }),
  };
}

type FilterInput = Pick<ListCodesInput, "batchId" | "exported" | "keyId" | "q" | "source" | "status" | "userId">;

/** 搜索内容里有卡密不会出现的字符时，不可能搜到 */
function toFilter({ q, ...filter }: FilterInput, now: string): CodeFilter | null {
  const prefix = q === null ? null : normalizeSearch(q);
  return q !== null && prefix === null ? null : { ...filter, prefix, isBroadPrefix: prefix !== null && isBroadPrefix(getDb(), prefix), now };
}

export function listAdminCodes({ page, pageSize, ...input }: ListCodesInput) {
  const now = nowIso();
  const filter = toFilter(input, now);
  const totals = filter ? sumCodes(getDb(), filter) : { codes: 0, credits: 0, redeemedCodes: 0, redeemedCredits: 0 };
  // 按完整的卡密没有搜到：可能已经删除，买家来问时要查得到是什么时候、谁删的
  const code = totals.codes === 0 && input.q !== null ? normalizeCode(input.q) : null;
  return {
    codes: filter ? listCodes(getDb(), filter, { page, pageSize }).map((row) => toCode(row, now)) : [], total: totals.codes, totals, history: code ? readHistory(code) : [], page, pageSize,
  };
}

const readHistory = (code: string): RedeemHistory[] =>
  listCodeHistory(getDb(), code).map((row) => ({
    action: row.action as RedeemHistory["action"], at: row.created_at, actorName: row.actor_name, actorEmail: row.actor_email, detail: row.detail, logId: row.log_id, batchId: row.batch_id, credits: row.credits,
    previousStatus: row.previous_state, previousReason: row.previous_reason,
  }));

export function getAdminCode(id: string, page: Page): { code: AdminRedeemCode; history: RedeemHistory[]; redemptions: RedeemRecord[]; total: number } & Page {
  const now = nowIso();
  const [row] = listCodes(getDb(), { ids: [id], now }, { page: 1, pageSize: 1 });
  if (!row) {
    throw new CodedError("卡密不存在", 404, "code_not_found");
  }
  const redemptions = listRedemptions(getDb(), id, page).map((item): RedeemRecord => ({
    userId: item.user_id, userName: item.user_name, userEmail: item.user_email, credits: item.credits, redeemedAt: item.created_at,
  }));
  return { code: toCode(row, now), history: readHistory(row.code), redemptions, total: row.used_count, ...page };
}

export function listAdminBatches({ page, pageSize, ...filter }: Page & BatchFilter) {
  const { batches, total } = listBatches(getDb(), { ...filter, page, pageSize });
  return { batches: batches.map(toBatch), total, page, pageSize };
}

export function listAdminLogs({ action, ...page }: Page & { action: RedeemLogAction | null }) {
  const { logs, total } = listLogs(getDb(), { action, ...page });
  return {
    logs: logs.map((row): RedeemLog => ({
      id: row.id, action: row.action, actorName: row.actor_name, actorEmail: row.actor_email, batchId: row.batch_id, keyId: row.key_id, quantity: row.quantity, credits: row.credits, detail: row.detail,
      createdAt: row.created_at,
    })),
    total,
    ...page,
  };
}

/** 一次停用、启用、作废或删除涉及哪些卡密 */
export function listAdminLogCodes(logId: string, page: Page): { codes: RedeemLogCode[]; total: number } & Page {
  const log = readLog(getDb(), logId);
  if (!log) {
    throw new CodedError("操作记录不存在", 404, "log_not_found");
  }
  const codes = listLogCodes(getDb(), logId, page).map((row): RedeemLogCode => ({
    code: row.display, batchId: row.batch_id, credits: row.credits, previousStatus: row.previous_state, previousReason: row.previous_reason,
  }));
  return { codes, total: codes.length > 0 || page.page > 1 ? (log.quantity ?? 0) : 0, ...page };
}

// ---- 停用、启用、作废、删除、导出 ----

/** 一次事务最多处理多少张。一个密钥可能生成过几万张，一口气处理完，期间整个网站都不能响应 */
const changeChunk = 1_000;

/**
 * 对若干张、整个批次或整个密钥生成的操作。不适用的（例如删除已经兑换过的）跳过，返回实际处理了多少。
 * 很多时分批执行，写在同一条操作记录里：中途网站重启的话，记录里的张数就是已经处理的，再执行一次即可。
 */
export async function changeAdminCodes(adminId: string, { action, batchId, ids, keyId, reason, since }: ChangeCodesInput): Promise<{ changed: number; skipped: number }> {
  const now = nowIso();
  const filter: CodeFilter = { batchId, ids, keyId, createdSince: since, now };
  const targets = listCodeIds(getDb(), filter);
  let changed = 0;
  let logId: string | null = null;
  for (let start = 0; start < targets.length; start += changeChunk) {
    const result = atomic((database) =>
      changeCodes(database, action, { ...filter, ids: targets.slice(start, start + changeChunk) }, {
        reason, actor: assertActiveAdmin(adminId), keyId, now, logId, isWhole: targets.length <= changeChunk,
      }),
    );
    changed += result.codes;
    logId = result.logId;
    await nextTurn();
  }
  return { changed, skipped: targets.length - changed };
}

/** 一次最多导出多少张 */
export const maxExport = 20_000;
const statusLabels: Record<RedeemCodeStatus, string> = { active: "可用", used: "已用完", disabled: "已停用", voided: "已作废", expired: "已过期" };

/**
 * text 每行只有卡密，可以直接贴进发卡网的库存；csv 另有积分和状态。取出的同时记为已经交出去，因此文件没有存下来时，
 * 要用 exportId 重新下载那一次，再按“没有交出去过的”导出就找不到了。
 */
export function exportCodes(adminId: string, { exportId, format, ids, ...input }: ExportCodesInput): { content: string; count: number; skipped: number; exportId: string } {
  return atomic((database) => {
    const actor = assertActiveAdmin(adminId);
    const now = nowIso();
    const log = exportId ? readLog(database, exportId) : null;
    // “重新下载”自己也有一条记录，用它的编号时找到最初的那一次
    const previous = log?.export_id ? readLog(database, log.export_id) : log;
    if (exportId && previous?.action !== "exported") {
      throw new CodedError("没有这次导出的记录", 404, "log_not_found");
    }
    const filter: CodeFilter | null = previous ? { exportId: previous.id, status: input.status, now } : ids ? { ids, now } : toFilter(input, now);
    const totals = filter ? sumCodes(database, filter) : { codes: 0, credits: 0 };
    if (!filter || totals.codes === 0) {
      const hint = previous ? "，那次导出的都已经兑换、停用、作废、过期或删除" : !ids && input.exported === false ? "，可能都已经交出去过了（导出或复制过、由接口发出、手动添加）。要重新导出，请选择包括已经交出去的" : "";
      throw new CodedError(`没有符合条件的卡密${hint}`, 404, "no_codes");
    }
    if (totals.codes > maxExport) {
      throw new CodedError(`一次最多导出 ${maxExport} 张，请按批次或状态分开导出`, 400, "too_many_codes");
    }
    const rows = listCodeRows(database, filter, maxExport);
    const scope = previous ? { batchId: previous.batch_id, keyId: previous.key_id } : ids ? {} : { batchId: input.batchId, keyId: input.keyId };
    const detail = `${format === "csv" ? "CSV" : "文本"}${previous ? "，重新下载" : ""}`;
    const logId = insertLog(database, { action: "exported", actor, ...scope, exportId: previous?.id, quantity: rows.length, credits: totals.credits, detail, now });
    if (!previous) {
      markExported(database, logId, rows.map(({ id }) => id), now);
    }
    // 卡密、积分和状态里都不会有逗号、引号或公式开头的字符，不需要转义
    const content =
      format === "csv"
        ? `\uFEFF${["卡密,积分,状态", ...rows.map((row) => `${row.display},${row.credits},${statusLabels[statusOf(row, now)]}`)].join("\r\n")}\r\n`
        : `${rows.map(({ display }) => display).join("\n")}\n`;
    return { content, count: rows.length, skipped: (previous?.quantity ?? rows.length) - rows.length, exportId: previous?.id ?? logId };
  });
}

