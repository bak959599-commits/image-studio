// 注册时的邮箱验证码：发送和核对。发信在 lib/mail.ts，表在 lib/email-code-store.ts。
import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isRegistrationOpen } from "./auth";
import { CodedError } from "./coded-error";
import { atomic, countUsers, getMailSettings, getPublicSiteSettings, getUserByEmail, isEmailCodeRequired, nowIso } from "./db";
import { closeEmailCode, countEmailCodes, countWrongCode, currentEmailCode, deleteEmailCode, insertEmailCode, matchesCode } from "./email-code-store";
import { dayAgo, escapeHtml, sendMail } from "./mail";
import { isDomainAllowed } from "./mail-settings";
import { emailCodeRules } from "./mail-types";
import { MailError } from "./mailer";
import type { MailMessage } from "./mailer";

const { digits, maxAttempts, minutes, perHour, resendSeconds } = emailCodeRules;
const after = (time: string | number, milliseconds: number): number => new Date(time).getTime() + milliseconds;

/** 重新发送得太快，带上还要等几秒，界面据此倒计时 */
export class ResendTooSoonError extends CodedError {
  constructor(readonly waitSeconds: number) {
    super(`刚刚已经发送过，请 ${waitSeconds} 秒后再试`, 429, "email_code_too_soon");
  }
}

/** 管理员限制了邮箱域名时检查。创建第一个账号时不限制 */
export function assertEmailAllowed(email: string): void {
  const { allowedDomains } = getMailSettings();
  if (countUsers() > 0 && !isDomainAllowed(email, allowedDomains)) {
    const shown = allowedDomains.slice(0, 10).map((domain) => `@${domain}`).join("、");
    throw new CodedError(`本站只允许用这些邮箱注册：${shown}${allowedDomains.length > 10 ? " 等" : ""}`, 400, "email_domain_not_allowed");
  }
}

/** 现在能不能给这个邮箱发验证码；不涉及它有没有注册过 */
export function assertCodeAvailable(email: string): void {
  if (!isRegistrationOpen()) {
    throw new CodedError("当前站点暂未开放注册，请联系管理员创建账号", 403, "registration_closed");
  }
  if (!isEmailCodeRequired()) {
    throw new CodedError("现在注册不需要邮箱验证码，直接注册即可", 400, "email_code_disabled");
  }
  assertEmailAllowed(email);
}

/** 检查各项次数限制并占住一次。先占住再发信：发信要几秒，等发完才计数的话，同时发来很多请求就能绕过限制 */
function reserveCode(email: string): { id: string; code: string } {
  return atomic((database) => {
    if (getUserByEmail(email)) {
      throw new CodedError("该邮箱已注册", 409, "email_taken");
    }
    const now = Date.now();
    const recent = countEmailCodes(database, new Date(after(now, -3_600_000)).toISOString(), email);
    const wait = recent.lastAt ? after(recent.lastAt, resendSeconds * 1_000) - now : 0;
    if (wait > 0) {
      throw new ResendTooSoonError(Math.ceil(wait / 1_000));
    }
    if (recent.firstAt && recent.count >= perHour) {
      const waitMinutes = Math.max(1, Math.ceil((after(recent.firstAt, 3_600_000) - now) / 60_000));
      throw new CodedError(`这个邮箱一小时内最多获取 ${perHour} 次验证码，请约 ${waitMinutes} 分钟后再试`, 429, "email_code_too_many");
    }
    if (countEmailCodes(database, dayAgo()).count >= getMailSettings().dailyLimit) {
      throw new CodedError("今天的验证码邮件已经发完了，请明天再试，或联系管理员", 429, "email_code_daily_limit");
    }
    const code = String(crypto.randomInt(10 ** digits)).padStart(digits, "0");
    const id = insertEmailCode(database, { email, code, now: new Date(now).toISOString(), expiresAt: new Date(after(now, minutes * 60_000)).toISOString() });
    return { id, code };
  });
}

function codeMessage(to: string, code: string): Omit<MailMessage, "fromName"> {
  const { siteTitle } = getPublicSiteSettings();
  const note = `${minutes} 分钟内有效，请不要告诉别人。如果不是你本人操作，请忽略这封邮件。`;
  return {
    to,
    subject: `${siteTitle} 注册验证码：${code}`,
    text: `你正在注册 ${siteTitle}，验证码是：\n\n${code}\n\n${note}\n`,
    html: `<p>你正在注册 ${escapeHtml(siteTitle)}，验证码是：</p><p style="font-size:28px;font-weight:bold;letter-spacing:4px">${code}</p><p>${note}</p>`,
    secrets: [code],
  };
}

/** 发信服务器没有反应时，每封都要占住一个连接十几秒 */
const maxSending = 20;
let sending = 0;

/** 只给普通访客看概述，具体原因在日志和管理员的设置页里 */
export async function sendRegistrationCode(email: string): Promise<void> {
  if (sending >= maxSending) {
    throw new CodedError("现在获取验证码的人太多，请稍后再试", 503, "mail_busy");
  }
  const { code, id } = reserveCode(email);
  sending += 1;
  try {
    await sendMail(codeMessage(email, code), "email code");
  } catch (error) {
    if (error instanceof MailError && error.maybeSent) {
      // 邮件可能会到，因此留着这个验证码，也算一次
      throw new CodedError("没有等到发信服务的确认，邮件可能已经发出。请先到邮箱里看看，没有收到再重新发送", 503, "mail_unconfirmed");
    }
    // 没有发出去的不算次数；之前发过的验证码恢复有效
    atomic((database) => deleteEmailCode(database, id));
    if (!(error instanceof MailError)) {
      throw error;
    }
    throw error.kind === "recipient"
      ? new CodedError("邮件送不到这个邮箱，请检查是否写对，或换一个邮箱", 400, "email_rejected")
      : new CodedError("验证码邮件没有发出去，请稍后再试", 503, "mail_failed");
  } finally {
    sending -= 1;
  }
}

/** 去掉空格，全角数字换成半角 */
function readCode(input: string | null): string {
  const code = (input ?? "").normalize("NFKC").replace(/\s+/g, "");
  if (code === "") {
    throw new CodedError("请填写邮箱验证码", 400, "email_code_required");
  }
  if (!new RegExp(`^\\d{${digits}}$`).test(code)) {
    throw new CodedError(`验证码是 ${digits} 位数字，请检查是否填对`, 400, "email_code_wrong");
  }
  return code;
}

const invalidCode = (): CodedError => new CodedError("验证码已失效，请重新发送", 400, "email_code_expired");

/** 注册时先核对一次，输错计入次数。这时还不算用掉：之后要花时间计算密码，可能注册不成 */
export function assertEmailCode(email: string, input: string | null): void {
  const code = readCode(input);
  const problem = atomic((database) => {
    const row = currentEmailCode(database, email, nowIso());
    if (!row) {
      return invalidCode();
    }
    if (matchesCode(row, code)) {
      return null;
    }
    const left = countWrongCode(database, row, maxAttempts, nowIso());
    return left > 0
      ? new CodedError(`验证码不正确，还可以再试 ${left} 次`, 400, "email_code_wrong")
      : new CodedError("验证码输错次数太多，已经作废，请重新发送", 400, "email_code_expired");
  });
  // 在事务外面抛出：在里面抛出会撤销刚记下的次数
  if (problem) {
    throw problem;
  }
}

/** 用掉验证码。必须与创建账号在同一个写事务里：要么都成功，要么都不发生 */
export function spendEmailCode(database: DatabaseSync, email: string, input: string | null): void {
  const code = readCode(input);
  const now = nowIso();
  const row = currentEmailCode(database, email, now);
  if (!row || !matchesCode(row, code)) {
    throw invalidCode();
  }
  closeEmailCode(database, row.id, now);
}
