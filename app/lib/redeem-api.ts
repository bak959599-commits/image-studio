// 开放接口：脚本或发卡平台用接口密钥生成、查询、作废卡密。以及接口密钥的管理。
//
// 只认请求头里的密钥，从不读取 Cookie：浏览器里的登录状态调不动它，因此也不检查请求来源。
// 密钥泄露时，每 24 小时最多能发出一个每日上限；另外，猜中去重标识和全部参数的话，还能取回之前 24 小时内生成的（同样不超过一个上限）。
// 它只能查询和作废通过接口生成的卡密。
import crypto from "node:crypto";
import { BlockList, isIP } from "node:net";
import type { DatabaseSync } from "node:sqlite";
import { NextRequest, NextResponse } from "next/server";
import { ZodError } from "zod";
import type { ZodTypeAny } from "zod";
import { assertActiveAdmin, confirmPassword } from "./admin-security";
import type { SessionActor } from "./auth";
import { CodedError } from "./coded-error";
import { appConfig } from "./config";
import { atomic, getCreditSettings, getDb, getRedeemSettings, getUserById, nowIso } from "./db";
import { describeError, readJson } from "./http";
import { rawClientIp, takeRateLimit } from "./rate-limit";
import { assertWithinLimits, dayAgo, redeemDisabled } from "./redeem";
import { normalizeCode } from "./redeem-code";
import { parseOpen } from "./redeem-schemas";
import type { CreateKeyInput, IssueCodesInput, UpdateKeyInput } from "./redeem-schemas";
import {
  changeCodes, countCalls, countReplayed, deleteKey, findBatchByRequest, findCode, insertBatch, insertCall, insertKey, insertLog, listCalls, listKeys, listRedemptions, markReplayed, noteKeyConflict, noteKeyUse, readBatch,
  readBatchCodes, readKey, statusOf, sumIssued, updateKey,
} from "./redeem-store";
import type { RedeemBatchRow, RedeemCodeRow, RedeemKeyRow } from "./redeem-store";
import type { RedeemCall, RedeemCodeStatus, RedeemKey } from "./redeem-types";

/** 每个密钥每分钟最多调用多少次；同一来源每分钟最多用错误的密钥尝试多少次 */
export const apiLimits = { callsPerMinute: 60, wrongKeysPerMinute: 20 };
const maxKeys = 50;
/** 同一个去重标识在这么久之内重试，才会再次返回卡密。与每日上限的算法一致：能取回的旧卡密合计不超过一个上限 */
export const replayHours = 24;
/**
 * 一个密钥 24 小时内最多重取多少个不同的批次；去重标识对不上这么多次之后，也不再返回以前的卡密。
 * 每日上限管不到重取：拿到密钥的人先用完额度，再猜订单号，猜错不花额度，猜中就能拿到别人买的卡密。
 * 刚生成的不计入：付款平台会重复通知（彩虹易支付在 1、3、20 分钟后重发），有的脚本每单都调用两次，不能因此用完名额。
 * 要读很久以前的才受限制；刚生成的这些，合计也不会超过每日上限。
 */
export const freshMinutes = 30;
export const maxReplays = 20;
export const maxConflicts = 10;
/** 被拒绝的调用，每个密钥每分钟最多记这么多条，密钥不对的合计也是这么多：不能让人用它写满数据库 */
const refusedLogsPerMinute = 30;
const maxBodyBytes = 16 * 1024;

// ---- 密钥 ----

const hashKey = (key: string): Buffer => crypto.createHash("sha256").update(key).digest();
const keyPattern = /^isk_([a-z0-9]{10})_[A-Za-z0-9_-]{43}$/;

/** isk_ 加 10 位公开的编号，再加 256 位随机数。编号用来查找和分辨，不是秘密 */
function createKeyText(): { id: string; key: string } {
  const id = Array.from({ length: 10 }, () => "abcdefghijklmnopqrstuvwxyz0123456789"[crypto.randomInt(36)]).join("");
  return { id, key: `isk_${id}_${crypto.randomBytes(32).toString("base64url")}` };
}

const isCreatorActive = (row: RedeemKeyRow): boolean => {
  const creator = getUserById(row.creator_id);
  return creator?.role === "admin" && creator.status === "active";
};

function toKey(row: RedeemKeyRow): RedeemKey {
  const database = getDb();
  const since = dayAgo();
  return {
    id: row.id,
    name: row.name,
    enabled: row.enabled === 1,
    creatorActive: isCreatorActive(row),
    allowedIps: JSON.parse(row.allowed_ips) as string[],
    dailyCredits: row.daily_credits,
    maxCreditsPerCall: row.max_credits_per_call,
    issuedLast24h: sumIssued(database, row.id, since),
    issuedTotal: sumIssued(database, row.id),
    callsLast24h: countCalls(database, row.id, since),
    lastUsedAt: row.last_used_at,
    lastUsedIp: row.last_used_ip,
    createdAt: row.created_at,
    createdBy: row.creator_name,
    createdByEmail: row.creator_email,
  };
}

/** 没有指定信任哪个请求头时，来源地址可以伪造，按 IP 限制不可靠 */
export const listAdminKeys = (): { keys: RedeemKey[]; ipReliable: boolean } => ({ keys: listKeys(getDb()).map(toKey), ipReliable: appConfig.trustedProxyIpHeader !== "" });

const assertCaps = ({ dailyCredits, maxCreditsPerCall }: { dailyCredits: number; maxCreditsPerCall: number }): void => {
  if (maxCreditsPerCall > dailyCredits) {
    throw new CodedError("单次上限不能超过每日上限", 400, "invalid_limits");
  }
};

/** 密钥本身只在这里返回一次，之后只有摘要，谁也查不到 */
export async function createKey(session: SessionActor, input: CreateKeyInput): Promise<{ key: RedeemKey; secret: string }> {
  assertCaps(input);
  await confirmPassword(session, input.currentPassword);
  const { id, key: secret } = createKeyText();
  atomic((database) => {
    const creator = assertActiveAdmin(session.id);
    if (listKeys(database).length >= maxKeys) {
      throw new CodedError(`最多 ${maxKeys} 个密钥，请先删除不用的`, 409, "too_many_keys");
    }
    const { allowedIps, dailyCredits, maxCreditsPerCall, name } = input;
    const now = nowIso();
    insertKey(database, { id, name, secretHash: hashKey(secret).toString("hex"), allowedIps, dailyCredits, maxCreditsPerCall, creator, now });
    insertLog(database, { action: "key_created", actor: creator, keyId: id, credits: dailyCredits, detail: `${name}（isk_${id}_…），每日上限 ${dailyCredits}，单次上限 ${maxCreditsPerCall}，来源 ${allowedIps.join("、") || "不限"}`, now });
  });
  return { key: toKey(readKey(getDb(), id) as RedeemKeyRow), secret };
}

function readExistingKey(id: string): RedeemKeyRow {
  const row = readKey(getDb(), id);
  if (!row) {
    throw new CodedError("密钥不存在", 404, "key_not_found");
  }
  return row;
}

type KeyFields = Pick<RedeemKey, "allowedIps" | "dailyCredits" | "enabled" | "maxCreditsPerCall" | "name">;
const fieldsOf = (row: RedeemKeyRow): KeyFields => ({
  name: row.name, enabled: row.enabled === 1, allowedIps: JSON.parse(row.allowed_ips) as string[], dailyCredits: row.daily_credits, maxCreditsPerCall: row.max_credits_per_call,
});

/** 创建人已经不是可用的管理员时，启用了也不能用，反而会在他恢复的那一刻突然生效 */
function assertCreatorActive(id: string): void {
  if (!isCreatorActive(readExistingKey(id))) {
    throw new CodedError("创建这个密钥的管理员已经不是可用的管理员，不能启用。请新建一个密钥", 409, "creator_inactive");
  }
}

/** 放宽限制与创建密钥一样要确认密码；停用、收紧和改名是止损或无害的，不需要 */
const isLoosened = (before: KeyFields, after: KeyFields): boolean =>
  (after.enabled && !before.enabled) ||
  after.dailyCredits > before.dailyCredits ||
  after.maxCreditsPerCall > before.maxCreditsPerCall ||
  (before.allowedIps.length > 0 && (after.allowedIps.length === 0 || after.allowedIps.some((ip) => !before.allowedIps.includes(ip))));

export async function changeKey(session: SessionActor, id: string, { currentPassword, ...input }: UpdateKeyInput): Promise<RedeemKey> {
  const changes = Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as Partial<KeyFields>;
  const before = fieldsOf(readExistingKey(id));
  const planned = { ...before, ...changes };
  assertCaps(planned);
  if (planned.enabled && !before.enabled) {
    assertCreatorActive(id);
  }
  if (isLoosened(before, planned)) {
    await confirmPassword(session, currentPassword);
  }
  atomic((database) => {
    const actor = assertActiveAdmin(session.id);
    const current = fieldsOf(readExistingKey(id));
    const next = { ...current, ...changes };
    // 确认密码期间又被别人收紧或停用：按确认时看到的内容处理
    if (isLoosened(current, next) && JSON.stringify(current) !== JSON.stringify(before)) {
      throw new CodedError("密钥刚刚被其他人修改，请刷新后重试", 409, "key_conflict");
    }
    if (next.enabled && !current.enabled) {
      assertCreatorActive(id);
    }
    assertCaps(next);
    updateKey(database, id, next);
    const detail = [
      next.name === current.name ? next.name : `${current.name} 改名为 ${next.name}`,
      next.enabled === current.enabled ? "" : next.enabled ? "启用" : "停用",
      next.dailyCredits === current.dailyCredits ? "" : `每日上限 ${current.dailyCredits} → ${next.dailyCredits}`,
      next.maxCreditsPerCall === current.maxCreditsPerCall ? "" : `单次上限 ${current.maxCreditsPerCall} → ${next.maxCreditsPerCall}`,
      next.allowedIps.join() === current.allowedIps.join() ? "" : `来源 ${current.allowedIps.join("、") || "不限"} → ${next.allowedIps.join("、") || "不限"}`,
    ].filter(Boolean).join("，");
    insertLog(database, { action: "key_changed", actor, keyId: id, detail, now: nowIso() });
  });
  return toKey(readExistingKey(id));
}

export function removeKey(adminId: string, id: string): void {
  atomic((database) => {
    const actor = assertActiveAdmin(adminId);
    const { name } = readExistingKey(id);
    deleteKey(database, id, nowIso());
    insertLog(database, { action: "key_deleted", actor, keyId: id, detail: `${name}（isk_${id}_…）`, now: nowIso() });
  });
}

export function listAdminCalls({ keyId, page, pageSize, refused }: { keyId: string | null; page: number; pageSize: number; refused: boolean }) {
  const { calls, total } = listCalls(getDb(), { keyId, page, pageSize, refusedOnly: refused });
  return {
    calls: calls.map((row): RedeemCall => ({
      id: row.id, keyId: row.key_id, keyName: row.key_name, batchId: row.batch_id, action: row.action, status: row.status, error: row.error, quantity: row.quantity, credits: row.credits, ip: row.ip, createdAt: row.created_at,
    })),
    total,
    page,
    pageSize,
  };
}

// ---- 认证 ----

export function isIpAllowed(ip: string, allowed: string[]): boolean {
  if (allowed.length === 0) {
    return true;
  }
  const list = new BlockList();
  for (const range of allowed) {
    const [address, bits] = range.split("/");
    const family = isIP(address) === 6 ? "ipv6" : "ipv4";
    if (bits === undefined) {
      list.addAddress(address, family);
    } else {
      list.addSubnet(address, Number(bits), family);
    }
  }
  const family = isIP(ip);
  return family !== 0 && list.check(ip, family === 6 ? "ipv6" : "ipv4");
}

const wrongKey = (): CodedError => new CodedError("接口密钥不正确。请在请求头里写 Authorization: Bearer 密钥", 401, "invalid_api_key");

function readKeyText(request: NextRequest): string {
  const bearer = /^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization")?.trim() ?? "")?.[1];
  return bearer ?? request.headers.get("x-api-key")?.trim() ?? "";
}

/** 只核对密钥本身。编号不存在时也算一次摘要并比较，不从耗时上透露编号是否存在 */
function findKey(request: NextRequest): RedeemKeyRow | null {
  const text = readKeyText(request);
  const id = keyPattern.exec(text)?.[1];
  const row = id ? readKey(getDb(), id) : null;
  const expected = Buffer.from(row?.secret_hash ?? "", "hex");
  const isEqual = crypto.timingSafeEqual(hashKey(text), expected.length === 32 ? expected : Buffer.alloc(32));
  return row && isEqual ? row : null;
}

/** 密钥正确之后，现在能不能用。生成时在写事务里还要再确认一次 */
function assertUsable(row: RedeemKeyRow | null, ip: string): RedeemKeyRow {
  if (!row) {
    throw wrongKey();
  }
  if (row.enabled !== 1 || !isCreatorActive(row)) {
    throw new CodedError("这个接口密钥已停用", 403, "api_key_disabled");
  }
  if (!isIpAllowed(ip, JSON.parse(row.allowed_ips) as string[])) {
    throw new CodedError(`来源地址 ${ip} 不在这个密钥允许的范围内`, 403, "ip_not_allowed");
  }
  return row;
}

interface Outcome {
  status: number;
  body: object;
  /** 下面几项写进调用记录：重取时把 action 改成 replay */
  action?: RedeemCall["action"];
  batchId?: string;
  quantity?: number;
  credits?: number;
}

/** 去重标识对应的那一批已经生成过，但不再返回卡密。只告诉调用方是哪一批，让人到后台去查 */
class ReplayRefusedError extends CodedError {
  constructor(message: string, publicCode: string, readonly batchId: string) {
    super(message, 409, publicCode);
  }
}

/** 错误一律是 {"error": 说明, "code": 代码}，每种都有代码；服务器内部的错误不说细节 */
function describeFailure(error: unknown): { status: number; code: string; message: string; batchId?: string; isConflict?: boolean } {
  if (error instanceof ZodError) {
    return { status: 400, code: "invalid_request", message: [...new Set(error.issues.map((issue) => issue.message))].join("；") };
  }
  const { batchId, isConflict, message = "", publicCode, status } = error as { message?: string; publicCode?: string; status?: number; batchId?: string; isConflict?: boolean };
  if (typeof status !== "number" || status >= 500) {
    console.error("open api failed:", describeError(error));
    return { status: 500, code: "internal_error", message: "服务器处理失败，请用相同的 requestId 重试" };
  }
  return { status, code: publicCode ?? (status === 413 ? "request_too_large" : "invalid_request"), message, batchId, isConflict };
}

/** 所有开放接口共用：认证、限频、读取请求体、记录这次调用，并把错误写成统一的格式 */
export async function openRoute<Schema extends ZodTypeAny>(
  request: NextRequest, action: RedeemCall["action"], schema: Schema, run: (key: RedeemKeyRow, ip: string, input: Schema["_output"]) => Outcome,
): Promise<NextResponse> {
  const ip = rawClientIp(request);
  const headers = { "Cache-Control": "no-store" };
  let key: RedeemKeyRow | null = null;
  let outcome: Outcome | null = null;
  let failure: ReturnType<typeof describeFailure> | null = null;
  try {
    key = findKey(request);
    // 来源不明时不按来源限制：密钥有 256 位随机数，猜不出来，限制只是为了减少无用的请求
    if (!key && ip !== "unknown" && !takeRateLimit(`open-api-wrong:${ip}`, apiLimits.wrongKeysPerMinute, 60_000)) {
      return NextResponse.json({ error: "调用过于频繁，请稍后再试", code: "rate_limited" }, { status: 429, headers });
    }
    assertUsable(key, ip);
    if (!takeRateLimit(`open-api:${key?.id}`, apiLimits.callsPerMinute, 60_000)) {
      throw new CodedError(`调用过于频繁，每个密钥每分钟最多 ${apiLimits.callsPerMinute} 次`, 429, "rate_limited");
    }
    outcome = run(key as RedeemKeyRow, ip, parseOpen(schema, await readJson(request, { maxBytes: maxBodyBytes })));
  } catch (error) {
    failure = describeFailure(error);
  }
  recordCall(key, {
    action: outcome?.action ?? action, ip, status: failure?.status ?? outcome?.status ?? 500, error: failure?.isConflict ? "request_id_conflict" : (failure?.code ?? null), batchId: outcome?.batchId ?? failure?.batchId ?? null,
    quantity: outcome?.quantity ?? null, credits: outcome?.credits ?? null,
  });
  if (failure) {
    const { batchId, code, message: error, status } = failure;
    return NextResponse.json({ error, code, ...(batchId ? { batchId } : {}) }, { status, headers });
  }
  return NextResponse.json(outcome?.body, { status: outcome?.status, headers });
}

/** 成功的每次都记，次数受限频约束。记录失败不影响这次调用的结果：生成了什么已经在同一个事务里记进批次和操作记录 */
function recordCall(key: RedeemKeyRow | null, { batchId, ...call }: Pick<RedeemCall, "action" | "batchId" | "credits" | "error" | "ip" | "quantity" | "status">): void {
  const isConflict = key !== null && call.error === "request_id_conflict";
  // 冲突单独计算条数，不能让人先用别的错误把名额占满
  const isLogged = call.error === null || takeRateLimit(`open-api-refused:${isConflict ? "conflict:" : ""}${key?.id ?? "unknown"}`, refusedLogsPerMinute, 60_000);
  if (!isLogged && !isConflict) {
    return;
  }
  try {
    atomic((database) => {
      const now = nowIso();
      if (isLogged) {
        insertCall(database, { ...call, ip: call.ip.slice(0, 64), key_id: key?.id ?? null, batch_id: batchId, now });
      }
      if (key) {
        noteKeyUse(database, key.id, call.ip.slice(0, 64), now);
      }
      if (isConflict) {
        noteKeyConflict(database, key.id, { now, since: dayAgo() });
      }
    });
  } catch (error) {
    console.error("open api call not recorded:", describeError(error));
  }
}

// ---- 生成、查询、作废 ----

export interface OpenCode {
  code: string;
  credits: number;
  status: RedeemCodeStatus;
  expiresAt: string | null;
  createdAt: string;
  /** 被兑换的时间，还没有兑换为 null */
  redeemedAt: string | null;
}

function toOpenCode(row: RedeemCodeRow, now: string): OpenCode {
  const [redemption] = row.used_count > 0 ? listRedemptions(getDb(), row.id, { page: 1, pageSize: 1 }) : [];
  return { code: row.display, credits: row.credits, status: statusOf(row, now), expiresAt: row.expires_at, createdAt: row.created_at, redeemedAt: redemption?.created_at ?? null };
}

const issued = (batch: RedeemBatchRow, duplicate: boolean): object => ({
  batchId: batch.id,
  requestId: batch.request_id,
  /** true 表示同一个 requestId 之前已经生成过，这是当时那一批 */
  duplicate,
  credits: batch.credits,
  expiresAt: batch.expires_at,
  codes: readBatchCodes(getDb(), batch.id).map((row) => ({ code: row.display, status: statusOf(row, nowIso()) })),
});

/** 同一个 requestId、同样的参数再次调用。开关和上限都不看：那一批已经生成过了 */
function replay(database: DatabaseSync, key: RedeemKeyRow, batch: RedeemBatchRow): Outcome {
  if (batch.created_at <= new Date(Date.now() - replayHours * 3_600_000).toISOString()) {
    throw new ReplayRefusedError(`这个 requestId 在 ${replayHours} 小时以前已经生成过（批次 ${batch.id}），不再返回卡密，请到后台查看`, "request_id_expired", batch.id);
  }
  const since = dayAgo();
  const isFresh = batch.created_at > new Date(Date.now() - freshMinutes * 60_000).toISOString();
  const isGuessing = key.conflicts >= maxConflicts && key.conflicts_since !== null && key.conflicts_since > since;
  if (isGuessing || (!isFresh && batch.replayed_at === null && countReplayed(database, key.id, since) >= maxReplays)) {
    const reason = isGuessing ? "requestId 对不上的次数太多" : `已经重取过 ${maxReplays} 个较早的批次`;
    throw new ReplayRefusedError(`这个 requestId 已经生成过（批次 ${batch.id}）。这个密钥近 24 小时内${reason}，暂时不再返回以前的卡密，请到后台查看`, "request_id_locked", batch.id);
  }
  if (!isFresh) {
    markReplayed(database, batch.id, nowIso());
  }
  return { status: 200, body: issued(batch, true), action: "replay", batchId: batch.id, quantity: batch.quantity, credits: batch.total_credits };
}

/**
 * 去重标识已经用过，而参数不同。答复要与标识不存在时一样：先看能不能生成，能生成才说标识冲突，
 * 否则填一个超过上限的数，不花额度就能打听哪些订单号存在。不论答复是什么，都在内部计为一次冲突。
 */
function refuseConflict(database: DatabaseSync, key: RedeemKeyRow, input: { credits: number; quantity: number }): never {
  let refusal: unknown = new CodedError("这个 requestId 已经用于另一次生成，参数不同。新的订单请换一个 requestId", 409, "request_id_conflict");
  try {
    assertIssuable(database, key, input);
  } catch (error) {
    refusal = error;
  }
  throw Object.assign(refusal as Error, { isConflict: true });
}

/** 现在能不能生成这么多 */
function assertIssuable(database: DatabaseSync, key: RedeemKeyRow, input: { credits: number; quantity: number }): void {
  if (!getRedeemSettings().enabled) {
    throw redeemDisabled();
  }
  assertWithinLimits(input);
  const { creditUnit } = getCreditSettings();
  const total = input.credits * input.quantity;
  if (total > key.max_credits_per_call) {
    throw new CodedError(`超过这个密钥的单次上限：本次 ${total}，最多 ${key.max_credits_per_call} ${creditUnit}`, 403, "call_limit_exceeded");
  }
  const { credits: used } = sumIssued(database, key.id, dayAgo());
  if (used + total > key.daily_credits) {
    throw new CodedError(`超过这个密钥 24 小时内的上限：已发 ${used}，本次 ${total}，最多 ${key.daily_credits} ${creditUnit}`, 403, "daily_limit_exceeded");
  }
}

export function issueCodes(keyId: string, ip: string, { requestId, ...input }: IssueCodesInput): Outcome {
  return atomic((database) => {
    const key = assertUsable(readKey(database, keyId), ip);
    const requestJson = JSON.stringify([input.credits, input.quantity, input.validDays, input.note]);
    const existing = requestId ? findBatchByRequest(database, key.id, requestId) : null;
    if (existing?.request_json === requestJson) {
      return replay(database, key, existing);
    }
    if (existing) {
      refuseConflict(database, key, input);
    }
    assertIssuable(database, key, input);
    const total = input.credits * input.quantity;
    const now = nowIso();
    const expiresAt = input.validDays === null ? null : new Date(Date.now() + input.validDays * 86_400_000).toISOString();
    const actor = { id: key.id, name: key.name, email: null };
    const batchId = insertBatch(
      database, { source: "api", note: input.note, maxUses: 1, expiresAt, actor, apiKeyId: key.id, requestId, requestJson, now }, Array.from({ length: input.quantity }, () => ({ credits: input.credits })),
    );
    insertLog(database, { action: "issued", actor, batchId, keyId: key.id, quantity: input.quantity, credits: total, detail: input.note, now });
    return { status: 201, body: issued(readBatch(database, batchId) as RedeemBatchRow, false), batchId, quantity: input.quantity, credits: total };
  });
}

/** 只认通过接口生成的：密钥泄露时不能用来打听或作废后台生成、手动添加的卡密 */
function findOpenCode(text: string): RedeemCodeRow {
  const code = normalizeCode(text);
  const row = code ? findCode(getDb(), code) : null;
  if (row?.source !== "api") {
    throw new CodedError("没有通过接口生成过这张卡密", 404, "code_not_found");
  }
  return row;
}

export const queryCode = (text: string): Outcome => ({ status: 200, body: toOpenCode(findOpenCode(text), nowIso()) });

/**
 * 作废还没有兑换的卡密，买家退款时用。已经作废的再次调用也返回成功，方便重试。
 * 管理员停用着的也要真的作废：调用方看到成功就会退款，之后管理员重新启用时不能让它跟着恢复。
 */
export function voidCode(keyId: string, ip: string, { code, reason }: { code: string; reason: string }): Outcome {
  return atomic((database) => {
    const key = assertUsable(readKey(database, keyId), ip);
    const row = findOpenCode(code);
    if (row.state === "used") {
      throw new CodedError("这张卡密已经兑换，不能作废", 409, "already_redeemed");
    }
    const now = nowIso();
    if (row.state === "voided") {
      return { status: 200, body: toOpenCode(row, now), batchId: row.batch_id };
    }
    const { credits } = changeCodes(database, "void", { ids: [row.id], now }, {
      reason: reason || "通过接口作废", actor: { name: key.name, email: null }, keyId: key.id, now, isWhole: true,
    });
    return { status: 200, body: toOpenCode(findOpenCode(code), now), batchId: row.batch_id, quantity: 1, credits };
  });
}
