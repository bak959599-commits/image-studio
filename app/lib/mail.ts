// 发信设置、测试邮件，以及用保存的设置发信并记下成败。怎么连接服务器在 lib/mailer.ts，注册验证码在 lib/email-code.ts。
//
// 始终保证：“注册需要邮箱验证码”开着时，保存的这套发信设置一定测试成功过。
import { assertActiveAdmin, assertSeasonedAdmin, confirmPassword } from "./admin-security";
import type { SessionActor } from "./auth";
import { CodedError } from "./coded-error";
import { atomic, getAppSetting, getDb, getMailSettings, getPublicSiteSettings, nowIso, setAppSetting } from "./db";
import { countEmailCodes } from "./email-code-store";
import type { UpdateMailSettingsInput } from "./mail-schemas";
import { mailAlert, mailFingerprint, missingMailSettings, parseMailStatus, parseMailTested } from "./mail-settings";
import type { MailSettings, MailStatus, MailTested } from "./mail-settings";
import { mailAccountFields } from "./mail-types";
import type { AdminMailSettings, MailTestResult } from "./mail-types";
import { MailError, smtpMailer } from "./mailer";
import type { Mailer, MailMessage } from "./mailer";
import { consumeRateLimit } from "./rate-limit";

const dayMs = 86_400_000;
export const dayAgo = (): string => new Date(Date.now() - dayMs).toISOString();

// ---- 发信 ----

/** 以后有别的发信方式时，在这里按设置选用 */
const mailerFor = (settings: MailSettings): Mailer => smtpMailer(settings);

async function deliver(settings: MailSettings, message: Omit<MailMessage, "fromName">): Promise<{ encrypted: boolean }> {
  const missing = missingMailSettings(settings);
  if (missing.length > 0) {
    throw new MailError("connect", `发信设置不完整，还缺少：${missing.join("、")}`);
  }
  return mailerFor(settings).send({ ...message, fromName: settings.fromName || getPublicSiteSettings().siteTitle });
}

const readStatus = (): MailStatus => parseMailStatus(getAppSetting("mail_status"));
const saveStatus = (change: Partial<MailStatus>): void => atomic(() => setAppSetting("mail_status", JSON.stringify({ ...readStatus(), ...change })));

/** 发信要几秒，期间设置可能又变了：那时的成败与现在的这一套无关 */
const isCurrent = (settings: MailSettings): boolean => mailFingerprint(getMailSettings()) === mailFingerprint(settings);

/** 用现在保存的设置发一封邮件，并记下成败，管理员在设置页能看到。purpose 只用在日志里 */
export async function sendMail(message: Omit<MailMessage, "fromName">, purpose: string, settings = getMailSettings()): Promise<{ encrypted: boolean }> {
  try {
    const sent = await deliver(settings, message);
    saveStatus({ lastSuccessAt: nowIso(), ...(isCurrent(settings) ? { broken: null } : {}) });
    return sent;
  } catch (error) {
    if (error instanceof MailError) {
      console.error(`mail failed (${purpose}): ${error.kind}: ${error.message}`);
      saveStatus({ lastFailure: { at: nowIso(), reason: error.message }, ...(error.kind !== "recipient" && isCurrent(settings) ? { broken: error.message } : {}) });
    }
    throw error;
  }
}

export const escapeHtml = (text: string): string => text.replace(/[&<>"']/g, (character) => `&#${character.charCodeAt(0)};`);

function testMessage(to: string): Omit<MailMessage, "fromName"> {
  const { siteTitle } = getPublicSiteSettings();
  const text = `收到这封邮件，说明 ${siteTitle} 的发信设置可以使用。`;
  return { to, subject: `${siteTitle} 测试邮件`, text, html: `<p>${escapeHtml(text)}</p>` };
}

// ---- 设置 ----

/** 保存的这套设置测试成功的记录；没有测试过，或之后又改过时为 null */
function testedNow(settings: MailSettings): MailTested | null {
  const tested = parseMailTested(getAppSetting("mail_tested"));
  return tested?.fingerprint === mailFingerprint(settings) ? tested : null;
}

export function getAdminMailSettings(): AdminMailSettings {
  const settings = getMailSettings();
  const { password, ...shown } = settings;
  const status = readStatus();
  const tested = testedNow(settings);
  const sentLast24h = countEmailCodes(getDb(), dayAgo()).count;
  return {
    ...shown,
    passwordConfigured: password !== "",
    missing: missingMailSettings(settings),
    tested: tested && { at: tested.at, encrypted: tested.encrypted },
    sentLast24h,
    lastSuccessAt: status.lastSuccessAt,
    lastFailure: status.lastFailure,
    broken: status.broken !== null,
    alert: mailAlert(settings, status, sentLast24h),
  };
}

const invalidSettings = (message: string): CodedError => new CodedError(message, 400, "invalid_settings");

/** 合并并校验提交的设置，不写入 */
function mergeSettings(current: MailSettings, input: UpdateMailSettingsInput): MailSettings {
  // 测试邮件会把密码发给服务器：否则改一下服务器地址，就能把只写不读的密码套出来
  if (current.password && !input.password && input.host !== undefined && input.host !== current.host) {
    throw new CodedError("修改 SMTP 服务器时需要重新填写密码或授权码", 400, "mail_password_needed");
  }
  const next: MailSettings = {
    host: input.host ?? current.host,
    port: input.port ?? current.port,
    encryption: input.encryption ?? current.encryption,
    username: input.username ?? current.username,
    password: input.password || current.password,
    fromEmail: input.fromEmail ?? current.fromEmail,
    fromName: input.fromName ?? current.fromName,
    codeRequired: input.codeRequired ?? current.codeRequired,
    allowedDomains: input.allowedDomains ?? current.allowedDomains,
    dailyLimit: input.dailyLimit ?? current.dailyLimit,
  };
  const missing = missingMailSettings(next);
  if (next.codeRequired && missing.length > 0) {
    throw invalidSettings(`开启“注册需要邮箱验证码”之前还需要填写：${missing.join("、")}`);
  }
  return next;
}

const accountChanged = (before: MailSettings, after: MailSettings): boolean => mailAccountFields.some((field) => before[field] !== after[field]);

/**
 * 改发信账号，或者打开验证码。关闭验证码、改发件人名称和各项限制不需要。
 * 只要提交了密码就要确认，即使与现在的相同：否则可以根据“要不要登录密码”来猜它。
 */
const needsPassword = (before: MailSettings, after: MailSettings, input: UpdateMailSettingsInput): boolean =>
  Boolean(input.password) || accountChanged(before, after) || (after.codeRequired && !before.codeRequired);

/** 测试邮件每个管理员 10 分钟最多发这么多次 */
const maxTests = 10;
const countTest = (adminId: string): void => consumeRateLimit(`mail-test:${adminId}`, maxTests, "测试邮件发送过于频繁", 10 * 60_000);

/**
 * 保存之前保证验证码开着时一定发得出去：
 * 从关到开，要求现在保存的这套设置已经测试成功过；一直开着而改了发信账号，就先用新的设置发一封测试邮件，失败时什么都不保存，原来的继续使用。
 */
async function testBeforeSaving(session: SessionActor, before: MailSettings, planned: MailSettings, to: string): Promise<MailTested | null> {
  const isTested = testedNow(planned) !== null;
  if (!planned.codeRequired || (isTested && (before.codeRequired || !readStatus().broken))) {
    return null;
  }
  if (!before.codeRequired) {
    const reason = accountChanged(before, planned)
      ? "发信设置有改动。请先保存，再发送测试邮件，成功之后才能开启“注册需要邮箱验证码”"
      : isTested
        ? "最近一次发信失败了。请重新发送测试邮件，成功之后再开启“注册需要邮箱验证码”"
        : "请先用现在保存的发信设置成功发送一封测试邮件，再开启“注册需要邮箱验证码”";
    throw new CodedError(reason, 400, "mail_not_tested");
  }
  countTest(session.id);
  try {
    const { encrypted } = await deliver(planned, testMessage(to));
    return { fingerprint: mailFingerprint(planned), at: nowIso(), encrypted };
  } catch (error) {
    if (!(error instanceof MailError)) {
      throw error;
    }
    console.error(`mail failed (test before saving): ${error.kind}: ${error.message}`);
    throw new CodedError(`没有保存，原来的设置继续使用。用新的设置向 ${to} 发送测试邮件失败：${error.message}。也可以先关闭“注册需要邮箱验证码”再保存`, 400, "mail_test_failed");
  }
}

export async function updateMailSettings(session: SessionActor, input: UpdateMailSettingsInput): Promise<AdminMailSettings> {
  const before = getMailSettings();
  const planned = mergeSettings(before, input);
  const mustConfirm = needsPassword(before, planned, input);
  if (mustConfirm) {
    assertSeasonedAdmin(session.id);
    await confirmPassword(session, input.currentPassword);
  }
  const tested = await testBeforeSaving(session, before, planned, input.testTo ?? assertActiveAdmin(session.id).email);
  atomic(() => {
    const { email } = assertActiveAdmin(session.id);
    const current = getMailSettings();
    const next = mergeSettings(current, input);
    // 确认密码和测试期间设置又变了：按那时看到的内容处理，不能把没有确认、没有测试过的修改带进去
    if ((mustConfirm || tested || needsPassword(current, next, input)) && JSON.stringify(current) !== JSON.stringify(before)) {
      throw new CodedError("设置刚刚被其他人修改，请刷新后重试", 409, "settings_conflict");
    }
    const changed = (Object.keys(next) as Array<keyof MailSettings>).filter((field) => JSON.stringify(next[field]) !== JSON.stringify(current[field]));
    if (changed.length > 0) {
      const { password, ...saved } = next;
      setAppSetting("mail_settings", JSON.stringify(saved));
      if (password !== current.password) {
        setAppSetting("mail_smtp_password", password);
      }
      console.log(`mail settings changed by ${email}: ${changed.join(", ")}`);
    }
    if (tested) {
      setAppSetting("mail_tested", JSON.stringify(tested));
      saveStatus({ lastSuccessAt: tested.at, broken: null });
    }
  });
  return getAdminMailSettings();
}

/** 用现在保存的设置发一封测试邮件。没有发出去也正常返回，由界面显示原因 */
export async function sendTestMail(session: SessionActor, to: string): Promise<{ result: MailTestResult; settings: AdminMailSettings }> {
  const settings = getMailSettings();
  const missing = missingMailSettings(settings);
  if (missing.length > 0) {
    throw invalidSettings(`发送测试邮件之前，请先填写并保存：${missing.join("、")}`);
  }
  countTest(session.id);
  let result: MailTestResult;
  try {
    const { encrypted } = await sendMail(testMessage(to), "test", settings);
    atomic(() => {
      if (isCurrent(settings)) {
        setAppSetting("mail_tested", JSON.stringify({ fingerprint: mailFingerprint(settings), at: nowIso(), encrypted } satisfies MailTested));
      }
    });
    result = { sent: true, to, encrypted };
  } catch (error) {
    if (!(error instanceof MailError)) {
      throw error;
    }
    result = { sent: false, to, reason: error.message };
  }
  return { result, settings: getAdminMailSettings() };
}
