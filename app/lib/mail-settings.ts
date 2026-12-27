// 发信设置的解析、默认值和判断。不读数据库，由 lib/db.ts 和 lib/mail.ts 使用。
import crypto from "node:crypto";
import { isIP } from "node:net";
import { mailAccountFields } from "./mail-types";
import type { AdminMailSettings, MailEncryption } from "./mail-types";

/** 连接一个发信服务器需要的全部内容 */
export interface SmtpAccount {
  host: string;
  port: number;
  encryption: MailEncryption;
  username: string;
  password: string;
  fromEmail: string;
}

export interface MailSettings extends SmtpAccount {
  fromName: string;
  codeRequired: boolean;
  allowedDomains: string[];
  dailyLimit: number;
}

const defaults: MailSettings = {
  host: "", port: 465, encryption: "ssl", username: "", password: "", fromEmail: "", fromName: "", codeRequired: false, allowedDomains: [], dailyLimit: 200,
};

function parseObject<T>(json: string | null): Partial<T> {
  try {
    return (JSON.parse(json ?? "{}") as Partial<T> | null) ?? {};
  } catch {
    return {}; // 内容损坏时按没有保存过处理
  }
}

/** 密码单独存放，不在 json 里 */
export const parseMailSettings = (json: string | null, password: string | null): MailSettings => ({ ...defaults, ...parseObject<MailSettings>(json), password: password ?? "" });

/** 去掉结尾的点，统一成小写；不是域名或 IP 时返回 null */
export function normalizeMailHost(text: string): string | null {
  const host = text.trim().replace(/\.$/, "").toLowerCase();
  return host.length <= 253 && (isIP(host) !== 0 || /^[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?(\.[a-z0-9_]([a-z0-9_-]*[a-z0-9_])?)*$/.test(host)) ? host : null;
}

/** 发信之前还缺少的内容 */
export const missingMailSettings = (settings: SmtpAccount): string[] =>
  [settings.host ? "" : "SMTP 服务器", settings.username ? "" : "账号", settings.password ? "" : "密码或授权码", settings.fromEmail ? "" : "发件邮箱"].filter(Boolean);

/** 代表一套发信设置，用来判断“测试成功的是不是现在这一套”。改回原来的设置时，原来的测试仍然算数 */
export const mailFingerprint = (account: SmtpAccount): string =>
  crypto.createHash("sha256").update(JSON.stringify(mailAccountFields.map((field) => account[field]))).digest("hex");

/** 最近一次测试成功的是哪一套设置 */
export interface MailTested {
  fingerprint: string;
  at: string;
  encrypted: boolean;
}

export function parseMailTested(json: string | null): MailTested | null {
  const { at, encrypted, fingerprint } = parseObject<MailTested>(json);
  return at && fingerprint ? { at, fingerprint, encrypted: encrypted === true } : null;
}

export interface MailStatus extends Pick<AdminMailSettings, "lastSuccessAt" | "lastFailure"> {
  /** 发信坏了的原因，之后有一封发送成功就清空。只是某一个收件地址有问题时不改它：既不说明坏了，也不说明好了 */
  broken: string | null;
}

export const parseMailStatus = (json: string | null): MailStatus => ({ lastSuccessAt: null, lastFailure: null, broken: null, ...parseObject<MailStatus>(json) });

/** 验证码开着却发不出去时，写明原因，提醒管理员 */
export function mailAlert(settings: MailSettings, { broken }: Pick<MailStatus, "broken">, sentLast24h: number): string | null {
  if (!settings.codeRequired) {
    return null;
  }
  if (broken) {
    return `注册需要邮箱验证码，但最近发信失败了，新用户可能注册不了。原因：${broken}`;
  }
  return sentLast24h >= settings.dailyLimit ? `过去 24 小时已经发了 ${sentLast24h} 封验证码邮件，达到上限，新用户暂时注册不了。如果不是有人恶意刷，可以调高上限` : null;
}

const domainOf = (email: string): string => email.slice(email.lastIndexOf("@") + 1).toLowerCase();

/** 域名要完全相同：填 example.com 不包括 mail.example.com */
export const isDomainAllowed = (email: string, allowedDomains: string[]): boolean => allowedDomains.length === 0 || allowedDomains.includes(domainOf(email));

/** 放进邮件头之前：换行和其他控制字符都变成空格，否则可以借站点名称、发件人名称加上别的邮件头 */
export const headerText = (text: string, maxLength = 100): string => [...text.replace(/[\p{C}\p{Zl}\p{Zp}]+/gu, " ").trim()].slice(0, maxLength).join("");
