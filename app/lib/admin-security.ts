// 敏感操作前的二次确认：只有登录会话不够，还要当前管理员的登录密码。
// 用于修改收款账户、开启充值、修改发信账号、未经平台核对的入账、增减管理员，以及退出其他登录。站内账号都有本地密码（OAuth 只用于上游的 OpenAI 账号）。
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as wait } from "node:timers/promises";
import { insertAdminChange } from "./admin-log";
import type { AdminChangeAction, Person } from "./admin-log";
import { checkPassword, createUserSession, hashPasswordAsync } from "./auth";
import type { SessionActor } from "./auth";
import { CodedError } from "./coded-error";
import {
  atomic, createUser, deleteOtherSessions, deleteSessionByTokenHash, deleteUser, getSessionByTokenHash, getUserByEmail, getUserById, nowIso, refundConfirmAttempts, reserveConfirmAttempt,
  updateUser,
} from "./db";
import type { CreateUserInput, UpdateUserInput } from "./db";
import { consumeRateLimit, countAccountLogin } from "./rate-limit";
import { disableKeysOf, insertLog } from "./redeem-store";
import type { UserRow } from "./types";

/** 新获得管理员权限的账号多久之后才能修改收款账户和发信账号，或禁用、降级、删除其他管理员 */
export const newAdminHours = 24;

/** 每个登录总共只有这么多次机会，用完即失效。次数记在会话上，随它一起消失，重启网站也不清零 */
const maxConfirmFailures = 10;

/**
 * 校验当前账号的登录密码。所有需要确认的操作共用同一个错误次数，按登录（而不是按账号）计：
 * 盗用登录的人用完次数后只会让他自己的登录失效，不影响真正的管理员；不知道密码的人也建不了新的登录，因此猜不下去。
 * 校验是异步的，期间账号可能被改动：调用方在写事务里要用 assertActiveAdmin 重新确认。
 */
export async function confirmPassword(actor: SessionActor, password: string | undefined): Promise<UserRow> {
  const user = getUserById(actor.id);
  if (!user) {
    throw new CodedError("请先登录", 401, "login_required");
  }
  if (!password) {
    throw new CodedError("这项操作需要输入当前账号的登录密码", 403, "password_required");
  }
  const locked = (): CodedError => new CodedError("密码错误次数过多，请重新登录", 401, "password_locked");
  const loggedOut = (): CodedError => new CodedError("请先登录", 401, "login_required");
  // 先占用一次机会再校验：校验是异步的，等结果出来才计数的话，同时发很多请求就能绕过次数限制
  const attempt = reserveConfirmAttempt(actor.sessionHash, maxConfirmFailures);
  if (attempt === null) {
    // 线下核实入账会先查单十几秒，期间这个登录可能已经在别处被退出
    throw getSessionByTokenHash(actor.sessionHash) ? locked() : loggedOut();
  }
  let correct: boolean;
  try {
    correct = await checkPassword(password, user.password_hash, user.role === "admin" ? "admin" : "public");
  } catch (error) {
    refundConfirmAttempts(actor.sessionHash, 1); // 排队已满，根本没有校验成
    throw error;
  }
  if (correct) {
    refundConfirmAttempts(actor.sessionHash, attempt);
    return user;
  }
  if (attempt < maxConfirmFailures) {
    throw new CodedError("登录密码不正确", 403, "password_incorrect");
  }
  atomic((database) => {
    // 同时发来的多个错误请求只记一次
    if (deleteSessionByTokenHash(actor.sessionHash) && user.role === "admin") {
      insertAdminChange(database, { action: "password_exhausted", user, actor: user, now: nowIso() });
    }
  });
  throw locked();
}

/** 在写事务里调用：确认密码期间操作者可能已被禁用或降级 */
export function assertActiveAdmin(adminId: string): UserRow {
  const admin = getUserById(adminId);
  if (admin?.role !== "admin" || admin.status !== "active") {
    throw new CodedError("需要管理员权限", 403, "forbidden");
  }
  return admin;
}

/**
 * 登录时校验密码，正确时返回最新的账号。同一账号失败太多次后逐次变慢（不会因此停用账号），并给管理员留一条提醒。
 * 先等待再校验：正确和错误一样慢，否则不等答复就能判断。
 */
export async function verifyLogin(email: string, password: string): Promise<UserRow | null> {
  const user = getUserByEmail(email);
  if (!user) {
    return null;
  }
  const { delayMs, failed, forget } = countAccountLogin(user.id);
  let correct: boolean;
  try {
    if (delayMs > 0) {
      await wait(delayMs);
    }
    correct = await checkPassword(password, user.password_hash);
  } catch (error) {
    forget();
    throw error;
  }
  if (!correct) {
    if (failed() && user.role === "admin") {
      atomic((database) => insertAdminChange(database, { action: "login_failures", user, actor: user, now: nowIso() }));
    }
    return null;
  }
  forget();
  // 等待期间密码可能被重设，账号可能被禁用或删除
  const current = getUserById(user.id);
  return current?.password_hash === user.password_hash ? current : null;
}

/**
 * 退出这个账号的其他登录，返回退出了几个，以及当前浏览器的新会话令牌。当前的登录也要换新：
 * 登录被盗用最常见的方式是 Cookie 被复制，对方手里的就是当前这一个。
 */
export async function endOtherSessions(actor: SessionActor, password: string | undefined): Promise<{ ended: number; token: string }> {
  await confirmPassword(actor, password);
  return atomic(() => {
    // 等待期间这个登录可能已因禁用、重设密码或在别处退出而失效，不能借此得到新的登录
    if (!deleteSessionByTokenHash(actor.sessionHash)) {
      throw new CodedError("请先登录", 401, "login_required");
    }
    const ended = deleteOtherSessions(actor.id, actor.sessionHash);
    return { ended, token: createUserSession(actor.id).token };
  });
}

/** 每次登录每分钟最多新建多少个账号 */
const newAccountsPerMinute = 20;

/** 刚获得权限的管理员不能改收款账户，也不能先把其他管理员赶走再等满时间，给原来的管理员留出发现的时间 */
export function assertSeasonedAdmin(adminId: string): void {
  const since = getUserById(adminId)?.admin_since;
  if (since && since > new Date(Date.now() - newAdminHours * 3_600_000).toISOString()) {
    throw new CodedError(`获得管理员权限满 ${newAdminHours} 小时后才能修改收款账户、发信账号、卡密的购买链接和说明，或禁用、降级、删除其他管理员。请由其他管理员操作`, 403, "admin_too_new");
  }
}

/** 这次修改会怎样影响管理员：改动前后有一边是管理员，且角色或状态有变化。只涉及普通成员时为空 */
function adminActions(before: UserRow | null, after: { role: UserRow["role"]; status: UserRow["status"] } | null): AdminChangeAction[] {
  const [was, is] = [before?.role === "admin", after?.role === "admin"];
  if (!was && !is) {
    return [];
  }
  if (!before) {
    return ["created"];
  }
  if (!after) {
    return ["deleted"];
  }
  return [
    ...(was === is ? [] : [is ? ("promoted" as const) : ("demoted" as const)]),
    ...(before.status === after.status ? [] : [after.status === "active" ? ("enabled" as const) : ("disabled" as const)]),
  ];
}

/** 执行修改并留痕，在同一个事务里。涉及管理员时，调用方要先确认过密码 */
function commitAdminChange(session: SessionActor, actions: AdminChangeAction[], before: UserRow | null, run: () => UserRow): UserRow {
  return atomic((database) => {
    const actor: Person = assertActiveAdmin(session.id);
    // 确认密码期间账号又被改动：按确认时看到的内容处理，否则可能漏记或记错
    const current = before && getUserById(before.id);
    if (before && (current?.role !== before.role || current.status !== before.status)) {
      throw new CodedError("账号刚刚被其他人修改，请刷新后重试", 409, "account_conflict");
    }
    const user = run();
    for (const action of actions) {
      insertAdminChange(database, { action, user, actor, now: nowIso() });
    }
    // 他创建的接口密钥要真的停用：只在调用时看他现在是不是管理员的话，恢复账号的那一刻密钥就跟着恢复，而它可能在别人手里
    if (before && actions.some((action) => action === "demoted" || action === "disabled" || action === "deleted")) {
      stopKeysOf(database, before, actor, "创建它的管理员已被禁用、降级或删除");
    }
    return user;
  });
}

/** 停用某人创建的全部卡密接口密钥并留痕，返回停用了哪些。要再用就逐个启用，那时需要登录密码 */
export function stopKeysOf(database: DatabaseSync, creator: Person, actor: { name: string; email: string | null }, reason: string): string[] {
  return disableKeysOf(database, creator.id).map(({ id, name }) => {
    insertLog(database, { action: "key_changed", actor, keyId: id, detail: `${name}，停用：${reason}（${creator.email}）`, now: nowIso() });
    return name;
  });
}

async function applyAdminChange(
  session: SessionActor, password: string | undefined, actions: AdminChangeAction[], before: UserRow, run: () => UserRow,
): Promise<UserRow> {
  if (actions.some((action) => action === "disabled" || action === "demoted" || action === "deleted")) {
    assertSeasonedAdmin(session.id);
  }
  if (actions.length > 0) {
    await confirmPassword(session, password);
  }
  return commitAdminChange(session, actions, before, run);
}

export async function createAccount(
  session: SessionActor, input: Omit<CreateUserInput, "passwordHash"> & { password: string; currentPassword?: string },
): Promise<UserRow> {
  const { currentPassword, password, ...user } = input;
  // 新建普通成员不需要密码，却要算一次密码摘要：不限次数的话，盗用登录的人就能占满公共的队，站长从别处登录不进来。
  // 按登录计就够：不知道密码的人建不了新的登录，也不影响同一管理员的其他登录
  consumeRateLimit(`create-account:${session.sessionHash}`, newAccountsPerMinute, "新建账号过于频繁", 60_000);
  const actions = adminActions(null, { role: user.role, status: "active" });
  if (actions.length > 0) {
    await confirmPassword(session, currentPassword);
  }
  // 新建普通成员不需要密码，不能走管理员的队：否则盗用登录的人不停新建成员，就能挡住真正的管理员
  const passwordHash = await hashPasswordAsync(password, actions.length > 0 ? "admin" : "public");
  return commitAdminChange(session, actions, null, () => {
    if (getUserByEmail(user.email)) {
      throw new CodedError("该邮箱已注册", 409, "email_taken");
    }
    return createUser({ ...user, passwordHash });
  });
}

export function updateAccount(session: SessionActor, existing: UserRow, input: UpdateUserInput & { currentPassword?: string }): Promise<UserRow> {
  const { currentPassword, ...changes } = input;
  const after = { role: changes.role ?? existing.role, status: changes.status ?? existing.status };
  return applyAdminChange(session, currentPassword, adminActions(existing, after), existing, () => updateUser(existing.id, changes));
}

export function deleteAccount(session: SessionActor, existing: UserRow, currentPassword: string | undefined): Promise<UserRow> {
  return applyAdminChange(session, currentPassword, adminActions(existing, null), existing, () => deleteUser(existing.id));
}
