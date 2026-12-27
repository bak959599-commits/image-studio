import { isIPv6 } from "node:net";
import { NextRequest } from "next/server";
import { AuthError } from "./auth";
import { appConfig } from "./config";

interface WindowState {
  count: number;
  resetAt: number;
  /** 只有“同一账号的失败总数”用到：已经确认密码错误的次数，只增不减 */
  failures?: number;
}

const minuteMs = 60_000;
const hourMs = 60 * minuteMs;
const windows = new Map<string, WindowState>();

function now(): number {
  return Date.now();
}

let nextSweepAt = 0;

/** 清掉两张表里过期的记录。要遍历整张表，因此每分钟最多一次；读取时要自己检查那一条是否过期，不能直接用 */
function sweepExpired(): void {
  const currentTime = now();
  if (currentTime < nextSweepAt) {
    return;
  }
  nextSweepAt = currentTime + minuteMs;
  for (const [key, state] of windows) {
    if (state.resetAt <= currentTime) {
      windows.delete(key);
    }
  }
  for (const [key, state] of attempts) {
    if (state.expiresAt <= currentTime) {
      attempts.delete(key);
    }
  }
}

/** 固定窗口计数，返回计入这次之后的状态 */
function countInWindow(key: string, windowLengthMs: number): WindowState {
  sweepExpired();
  const existing = windows.get(key);
  const state = existing && existing.resetAt > now() ? existing : { count: 0, resetAt: now() + windowLengthMs };
  state.count += 1;
  windows.set(key, state);
  return state;
}

/** 每次调用计一次，超过 limit 返回 false。limit 为 0 表示不限制 */
export function takeRateLimit(key: string, limit: number, windowLengthMs = hourMs): boolean {
  if (limit <= 0) {
    return true;
  }
  const state = windows.get(key);
  if (state && state.resetAt > now() && state.count >= limit) {
    return false;
  }
  countInWindow(key, windowLengthMs);
  return true;
}

/** 与 takeRateLimit 相同，超过 limit 抛出 429 */
export function consumeRateLimit(key: string, limit: number, message: string, windowLengthMs = hourMs): void {
  if (!takeRateLimit(key, limit, windowLengthMs)) {
    const minutes = Math.max(1, Math.ceil(((windows.get(key)?.resetAt ?? 0) - now()) / minuteMs));
    throw new AuthError(`${message}，请约 ${minutes} 分钟后再试`, 429);
  }
}

/** 一个来源，以及它所在的 IPv6 /48 合计：一个人免费就能得到一整个 /48，里面有 65,536 个 /64 */
function consumeSourceLimit(name: string, request: Pick<NextRequest, "headers">, limits: { source: number; network: number }, message: string, windowLengthMs: number): string[] {
  const network = networkOf(request);
  const keys = [`${name}:${clientIpFromRequest(request)}`, ...(network ? [`${name}:${network}`] : [])];
  consumeRateLimit(keys[0], limits.source, message, windowLengthMs);
  if (network) {
    consumeRateLimit(keys[1], limits.network, message, windowLengthMs);
  }
  return keys;
}

/** 返回退还这一次的函数，用于密码计算排队已满、根本没有注册成的情况 */
export function assertRegistrationRate(request: Pick<NextRequest, "headers">): () => void {
  const limit = appConfig.registerRateLimitPerHour;
  const keys = consumeSourceLimit("register", request, { source: limit, network: limit * 3 }, "注册尝试过于频繁", hourMs);
  return () => {
    for (const key of keys) {
      const state = windows.get(key);
      if (state && state.count > 0) {
        state.count -= 1;
      }
    }
  };
}

/** 获取注册验证码。每次请求都计，不论有没有发出去：答复会说明邮箱是否注册过，不限次数的话可以拿来批量查 */
export function assertEmailCodeRate(request: Pick<NextRequest, "headers">): void {
  consumeSourceLimit("email-code", request, { source: 10, network: 30 }, "获取验证码过于频繁", hourMs);
}

/**
 * 登录和“退出其他登录”合计，不论成败都计数：校验密码很耗计算，而全站同时只能算几个，密码正确也不能不限次数。
 * 只按来源计，不按账号计：否则盗用登录的人会占掉真正主人的次数。
 */
export function assertPasswordCheckRate(request: Pick<NextRequest, "headers">): void {
  consumeSourceLimit("login", request, { source: 20, network: 60 }, "登录过于频繁", minuteMs);
}

export function assertPromptOptimizerRate(userId: string): void {
  consumeRateLimit(`optimize:${userId}`, appConfig.promptOptimizerRateLimitPerHour, "提示词优化使用过于频繁");
}

// ---- 来源地址 ----

/** 用于限频的来源。IPv6 用户通常拥有整个 /64，换地址没有成本，因此只看前 64 位；映射成 IPv6 的 IPv4 还原 */
export function clientIpFromRequest(request: Pick<NextRequest, "headers">): string {
  const ip = rawClientIp(request);
  if (!isIPv6(ip)) {
    return ip;
  }
  const groups = ipv6Groups(ip);
  if (groups.slice(0, 5).every((group) => group === 0) && groups[5] === 0xffff) {
    return [groups[6] >> 8, groups[6] & 255, groups[7] >> 8, groups[7] & 255].join(".");
  }
  return `${groups.slice(0, 4).map((group) => group.toString(16)).join(":")}::/64`;
}

/** IPv6 来源所在的 /48；IPv4（包括映射成 IPv6 的）返回 null */
function networkOf(request: Pick<NextRequest, "headers">): string | null {
  const source = clientIpFromRequest(request);
  return source.endsWith("::/64") ? `${source.split(":").slice(0, 3).join(":")}::/48` : null;
}

function ipv6Groups(ip: string): number[] {
  const parse = (part = ""): number[] =>
    part.split(":").filter(Boolean).flatMap((group) => {
      if (!group.includes(".")) {
        return [parseInt(group, 16)];
      }
      const [a, b, c, d] = group.split(".").map(Number);
      return [(a << 8) | b, (c << 8) | d];
    });
  const [head, tail] = ip.split("%")[0].split("::");
  const [left, right] = [parse(head), parse(tail)];
  return [...left, ...Array<number>(8 - left.length - right.length).fill(0), ...right];
}

/** 没有可用的请求头时返回 "unknown" */
export function rawClientIp(request: Pick<NextRequest, "headers">): string {
  // 配置后只信任这一个请求头，其余头部都可能由客户端伪造。
  if (appConfig.trustedProxyIpHeader) {
    return request.headers.get(appConfig.trustedProxyIpHeader)?.split(",")[0]?.trim() || "unknown";
  }
  const forwardedFor = request.headers.get("x-forwarded-for")?.split(",")[0]?.trim();
  return (
    forwardedFor ||
    request.headers.get("x-real-ip")?.trim() ||
    request.headers.get("cf-connecting-ip")?.trim() ||
    "unknown"
  );
}

// ---- 密码错误次数 ----

interface AttemptState {
  count: number;
  expiresAt: number;
}

export interface AttemptPolicy {
  max: number;
  /** 从第一次输错开始计时，到期清零 */
  windowMs: number;
  /** 次数用完之后还要等多久 */
  blockMs: number;
}

/** 按“来源 + 邮箱”计 */
const loginAttemptPolicy: AttemptPolicy = { max: 10, windowMs: 15 * minuteMs, blockMs: 15 * minuteMs };
/** 按“IPv6 /48 + 邮箱”计。换着 /64 猜同一个账号时，真正限制次数的是它 */
const networkAttemptPolicy: AttemptPolicy = { max: 30, windowMs: hourMs, blockMs: hourMs };
const attempts = new Map<string, AttemptState>();

function readAttempts(key: string): AttemptState | null {
  sweepExpired();
  const state = attempts.get(key);
  return state && state.expiresAt > now() ? state : null;
}

function isOutOfAttempts(key: string, { max }: AttemptPolicy): boolean {
  return (readAttempts(key)?.count ?? 0) >= max;
}

/** 占用一次机会，返回退还它的函数 */
function reserveAttempt(key: string, policy: AttemptPolicy): () => void {
  const currentTime = now();
  const state = readAttempts(key) ?? { count: 0, expiresAt: currentTime + policy.windowMs };
  state.count += 1;
  if (state.count >= policy.max) {
    state.expiresAt = Math.max(state.expiresAt, currentTime + policy.blockMs);
  }
  attempts.set(key, state);
  return () => {
    state.count -= 1;
  };
}

/**
 * 登录时，在校验密码之前先占用一次机会。顺序不能反过来：校验是异步的，等结果出来才计数的话，同时发很多请求就能绕过次数限制。
 * 次数已经用完时返回 null。refund 用于根本没有校验成的情况，例如排队已满；clear 在登录成功后调用。
 */
export function reserveLogin(request: Pick<NextRequest, "headers">, email: string): { refund: () => void; clear: () => void } | null {
  const network = networkOf(request);
  const limits: Array<[string, AttemptPolicy]> = [[`${clientIpFromRequest(request)}:${email.toLowerCase()}`, loginAttemptPolicy]];
  if (network) {
    limits.push([`${network}:${email.toLowerCase()}`, networkAttemptPolicy]);
  }
  if (limits.some(([key, policy]) => isOutOfAttempts(key, policy))) {
    return null;
  }
  const refunds = limits.map(([key, policy]) => reserveAttempt(key, policy));
  return {
    refund: () => refunds.forEach((refund) => refund()),
    clear: () => limits.forEach(([key]) => attempts.delete(key)),
  };
}

// ---- 兑换卡密的失败次数 ----

/** 随机生成的卡密猜不出来，这里防的是管理员自己写的、比较短的卡密。成功不清零，否则备几张小额卡密就能一直猜 */
const redeemPolicies = {
  user: { max: 10, windowMs: 30 * minuteMs, blockMs: 30 * minuteMs },
  source: { max: 30, windowMs: hourMs, blockMs: hourMs },
  network: { max: 60, windowMs: hourMs, blockMs: hourMs },
} satisfies Record<string, AttemptPolicy>;
/** 全站一小时内失败这么多次时提醒管理员 */
export const redeemFailureAlert = 100;

/**
 * 兑换之前调用。次数用完时 waitMinutes 是还要等多久，否则为 null；sharedOnly 表示用户自己的没有用完，只是同一来源或网段的用完了：
 * 别人输错不能连累他，系统生成的有效卡密仍要放行。failed 在兑换失败之后调用，这一小时的失败总数正好到提醒的次数时返回 true。
 * 校验卡密是同步的，中间不会插入别的请求，因此可以先校验再计数。
 */
export function redeemAttempts(request: Pick<NextRequest, "headers">, userId: string): { waitMinutes: number | null; sharedOnly: boolean; failed: () => boolean } {
  const source = clientIpFromRequest(request);
  const network = networkOf(request);
  const own: [string, AttemptPolicy] = [`redeem-user:${userId}`, redeemPolicies.user];
  const limits = [own];
  // 反向代理没有传来源地址时，所有人看起来都是同一个，不能按来源限制
  if (source !== "unknown") limits.push([`redeem:${source}`, redeemPolicies.source]);
  if (network) limits.push([`redeem:${network}`, redeemPolicies.network]);
  const blocked = limits.filter(([key, policy]) => isOutOfAttempts(key, policy)).map(([key]) => readAttempts(key)?.expiresAt ?? 0);
  return {
    waitMinutes: blocked.length > 0 ? Math.max(1, Math.ceil((Math.max(...blocked) - now()) / minuteMs)) : null,
    sharedOnly: blocked.length > 0 && !isOutOfAttempts(...own),
    failed: () => {
      limits.forEach(([key, policy]) => reserveAttempt(key, policy));
      return countInWindow("redeem-failures", hourMs).count === redeemFailureAlert;
    },
  };
}

// ---- 同一账号的失败总数 ----

/**
 * 换着来源猜同一个账号的密码时，按来源计数拦不住。超过 slowAfter 次后，对这个账号的登录逐次变慢，并提醒管理员。
 * 变慢只推迟每次的答复，同时发很多请求时猜测的速度并不会下降；真正能防住的是足够长的随机密码。
 * 不按失败次数停用账号，也不限制同一账号同时登录的数量：否则任何知道管理员邮箱的人都能让管理员登录不了。
 * 但攻击正在进行时不保证能登录：几百个来源同时在猜时，密码计算的队会排满，正确的密码也可能等 10 秒后得到 429，攻击停下后恢复。
 */
export const accountLoginLimits = { slowAfter: 30, stepMs: 500, maxDelayMs: 10_000 };

/**
 * 登录前调用。delayMs 是校验前要等的时间；forget 在密码正确或没有校验成时调用；
 * failed 在确认密码错误之后调用，这一小时里确认的错误正好到提醒的次数时返回 true。
 */
export function countAccountLogin(userId: string): { delayMs: number; failed: () => boolean; forget: () => void } {
  const state = countInWindow(`account-login:${userId}`, hourMs);
  const { maxDelayMs, slowAfter, stepMs } = accountLoginLimits;
  return {
    delayMs: Math.min(maxDelayMs, Math.max(0, state.count - slowAfter) * stepMs),
    // 不能用 count 判断：它包含正在校验和后来退回的请求，正好等于的那一次可能没有校验成，之后就再也等不到了
    failed: () => (state.failures = (state.failures ?? 0) + 1) === slowAfter,
    forget: () => {
      state.count -= 1;
    },
  };
}
