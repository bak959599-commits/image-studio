import crypto from "node:crypto";
import { promisify } from "node:util";
import { NextRequest, NextResponse } from "next/server";
import { appConfig } from "./config";
import {
  countUsers,
  createSession,
  deleteSessionByTokenHash,
  getDefaultGroup,
  getRegistrationSettings,
  getSessionByTokenHash,
  getUserById,
  isBootstrapTokenRequired,
  toPublicUser,
} from "./db";
import type { CurrentUser, UserRow } from "./types";

const sessionDurationMs = 1000 * 60 * 60 * 24 * 14;
const passwordKeyLength = 64;

/** 同步版本会占住整个进程约 50 毫秒，只给脚本和测试用；接口里用 hashPasswordAsync 和 checkPassword */
export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, passwordKeyLength).toString("hex");
  return `scrypt:${salt}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const [algorithm, salt, hash] = stored.split(":");
  if (algorithm !== "scrypt" || !salt || !hash) {
    return false;
  }

  const expected = Buffer.from(hash, "hex");
  const actual = crypto.scryptSync(password, salt, expected.length);
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

const scrypt = promisify(crypto.scrypt) as (password: string, salt: string, length: number) => Promise<Buffer>;
/** 线程池默认 4 个线程，读图片和域名解析也要用，密码计算最多占用 2 个 */
const maxHashing = 2;
/** 每条队的上限：每个约 50 毫秒，排满时最后一个约等 1 秒 */
const maxWaiting = 40;
let hashing = 0;
/** 登录和注册谁都能发，不能让它们把管理员确认密码的请求挤掉，因此管理员单独排队 */
export type HashingLane = "admin" | "public";
const waiting: Record<HashingLane, Array<() => void>> = { admin: [], public: [] };
let lastLane: HashingLane = "public";

/** 两条队都有人等时轮流处理：不能让一条队一直不空，另一条就永远等不到 */
function nextWaiting(): (() => void) | undefined {
  const isAdminTurn = waiting.public.length === 0 || lastLane === "public";
  lastLane = waiting.admin.length > 0 && isAdminTurn ? "admin" : "public";
  return waiting[lastLane].shift();
}

async function withHashingSlot<T>(lane: HashingLane, run: () => Promise<T>): Promise<T> {
  if (hashing < maxHashing) {
    hashing += 1;
  } else if (waiting[lane].length < maxWaiting) {
    await new Promise<void>((resolve) => waiting[lane].push(resolve)); // 名额由上一个直接转交
  } else {
    throw new AuthError("当前登录人数过多，请稍后再试", 429);
  }
  try {
    return await run();
  } finally {
    const next = nextWaiting();
    if (next) {
      next();
    } else {
      hashing -= 1;
    }
  }
}

export async function hashPasswordAsync(password: string, lane: HashingLane = "public"): Promise<string> {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = await withHashingSlot(lane, () => scrypt(password, salt, passwordKeyLength));
  return `scrypt:${salt}:${hash.toString("hex")}`;
}

/** 不占住主线程。调用前要先计入次数；不能在数据库事务里等待它 */
export async function checkPassword(password: string, stored: string, lane: HashingLane = "public"): Promise<boolean> {
  const [algorithm, salt, hash] = stored.split(":");
  if (algorithm !== "scrypt" || !salt || !hash) {
    return false;
  }
  const expected = Buffer.from(hash, "hex");
  const actual = await withHashingSlot(lane, () => scrypt(password, salt, expected.length));
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

export function createSessionToken(): string {
  return crypto.randomBytes(32).toString("base64url");
}

export function hashSessionToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function sessionExpiresAt(): string {
  return new Date(Date.now() + sessionDurationMs).toISOString();
}

function shouldUseSecureCookie(): boolean {
  const explicit = process.env.SESSION_COOKIE_SECURE?.trim().toLowerCase();
  if (explicit === "true") {
    return true;
  }
  if (explicit === "false") {
    return false;
  }
  return process.env.APP_BASE_URL?.startsWith("https://") ?? false;
}

/**
 * 启用 Secure 时用 __Host- 前缀：浏览器会拒绝带 Domain 的同名 Cookie，
 * 因此同一注册域名下的其他子站无法写入一个会话，把访客换成别人的账号。http 部署不能用这个前缀。
 */
export function sessionCookieName(): string {
  return shouldUseSecureCookie() ? "__Host-image_gen_session" : "image_gen_session";
}

export function setSessionCookie(response: NextResponse, token: string): void {
  response.cookies.set(sessionCookieName(), token, {
    httpOnly: true,
    sameSite: "lax",
    secure: shouldUseSecureCookie(),
    path: "/",
    maxAge: Math.floor(sessionDurationMs / 1000),
  });
}

export function clearSessionCookie(response: NextResponse): void {
  response.cookies.set(sessionCookieName(), "", {
    httpOnly: true,
    sameSite: "lax",
    secure: shouldUseSecureCookie(),
    path: "/",
    maxAge: 0,
  });
}

export function createUserSession(userId: string): { token: string } {
  const token = createSessionToken();
  createSession({
    userId,
    tokenHash: hashSessionToken(token),
    expiresAt: sessionExpiresAt(),
  });
  return { token };
}

/** 只用到 cookie，页面里没有 NextRequest 时可以传 { cookies: await cookies() } */
export function getRequestUser(request: { cookies: { get: (name: string) => { value: string } | undefined } }): CurrentUser | null {
  const token = request.cookies.get(sessionCookieName())?.value;
  if (!token) {
    return null;
  }

  const session = getSessionByTokenHash(hashSessionToken(token));
  if (!session) {
    return null;
  }

  const user = getUserById(session.user_id);
  if (!user || user.status === "disabled") {
    return null;
  }
  return toCurrentUser(user);
}

export function logoutRequest(request: NextRequest): void {
  const token = request.cookies.get(sessionCookieName())?.value;
  if (token) {
    deleteSessionByTokenHash(hashSessionToken(token));
  }
}

/** 操作者和他当前的登录。再次确认密码时按登录计错误次数，见 lib/admin-security.ts */
export interface SessionActor {
  id: string;
  sessionHash: string;
}

export function sessionActor(request: NextRequest, user: CurrentUser): SessionActor {
  return { id: user.id, sessionHash: hashSessionToken(request.cookies.get(sessionCookieName())?.value ?? "") };
}

/**
 * 写操作只接受本站页面发来的请求。Cookie 的 SameSite=Lax 拦不住两种情况：登录请求本来就不需要 Cookie；
 * 同一注册域名下的其他子站属于“同站”，会带上 Cookie。requireUser 会调用它；不经过 requireUser 的写接口要自己调用，
 * 支付平台的通知除外。不用 middleware：有 middleware 时 Next 默认只把请求体的前 10 MB 交给接口，会弄坏参考图上传。
 */
export function assertSameOrigin(request: Pick<NextRequest, "headers" | "method">): void {
  if (request.method === "GET" || request.method === "HEAD") {
    return;
  }
  const origin = request.headers.get("origin");
  const site = request.headers.get("sec-fetch-site");
  // 旧浏览器和脚本两个头都不发送；它们不会替别人带上 Cookie
  const allowed = origin === null ? site === null || site === "same-origin" || site === "none" : isOwnOrigin(origin, request.headers);
  if (!allowed) {
    warnAboutSiteAddress(origin, request.headers.get("host"));
    throw new AuthError("请求不是从本站页面发出的。请通过站点地址打开本站后重试", 403);
  }
}

let addressWarnedAt = 0;

/** 用户打开的就是本站，却因为站点地址填错而被拒绝：在日志里说明原因，每 10 分钟最多一行 */
function warnAboutSiteAddress(origin: string | null, host: string | null): void {
  if (!origin || !URL.canParse(origin) || new URL(origin).host !== host || Date.now() - addressWarnedAt < 600_000) {
    return;
  }
  addressWarnedAt = Date.now();
  console.warn(`login or change refused: APP_BASE_URL is ${appConfig.appBaseUrl}, but the browser opened ${new URL(origin).origin.slice(0, 200)}. Check APP_BASE_URL`);
}

function isOwnOrigin(origin: string, headers: Pick<Headers, "get">): boolean {
  if (!URL.canParse(origin)) {
    return false; // 例如 "null"
  }
  // 浏览器自己的判断：发起页面与目标的协议、域名、端口完全相同。网页脚本改不了它。用 https 时站点地址填错也不会把所有人挡在外面
  if (headers.get("sec-fetch-site") === "same-origin") {
    return true;
  }
  // 浏览器只对 https 和本机地址发送这个头。以下用于旧浏览器，以及 http 站点的所有浏览器
  const url = new URL(origin);
  const siteUrl = URL.canParse(appConfig.appBaseUrl) ? new URL(appConfig.appBaseUrl) : null;
  if (origin === siteUrl?.origin) {
    return true;
  }
  // 没有配置站点地址，或在本机（包括 SSH 隧道）打开时，与 Host 比较：它不受别的网站控制
  return url.host === headers.get("host") && (siteUrl === null || ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname));
}

export function requireUser(request: NextRequest): CurrentUser {
  assertSameOrigin(request);
  const user = getRequestUser(request);
  if (!user) {
    throw new AuthError("请先登录", 401);
  }
  return user;
}

export function requireAdmin(request: NextRequest): CurrentUser {
  const user = requireUser(request);
  if (user.role !== "admin") {
    throw new AuthError("需要管理员权限", 403);
  }
  return user;
}

export function toCurrentUser(user: UserRow): CurrentUser {
  const publicUser = toPublicUser(user);
  return {
    id: publicUser.id,
    email: publicUser.email,
    name: publicUser.name,
    role: publicUser.role,
    groupId: publicUser.groupId,
    groupName: publicUser.groupName,
    monthlyQuota: publicUser.monthlyQuota,
    monthUsed: publicUser.monthUsed,
    creditBalance: publicUser.creditBalance,
  };
}

export function nextUserRoleForRegistration(): "admin" | "member" {
  return countUsers() === 0 ? "admin" : "member";
}

/** 还没有账号且设置了 ADMIN_BOOTSTRAP_TOKEN 时，校验首个管理员的初始化口令；其他情况直接放行 */
export function isBootstrapTokenAccepted(token: string | null): boolean {
  if (!isBootstrapTokenRequired()) {
    return true;
  }
  const digest = (value: string): Buffer => crypto.createHash("sha256").update(value).digest();
  return crypto.timingSafeEqual(digest(token ?? ""), digest(appConfig.adminBootstrapToken));
}

export function defaultGroupIdForRegistration(): string {
  return getRegistrationSettings().registrationDefaultGroupId || getDefaultGroup().id;
}

export function isRegistrationOpen(): boolean {
  return getRegistrationSettings().registrationEnabled || countUsers() === 0;
}

export class AuthError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}
