// 发信设置的表单：预设、提交前的检查，以及只提交改过的字段。最终以服务端的校验（lib/mail-schemas.ts）为准。
import { mailLimits, mailPresets } from "@/lib/mail-types";
import type { AdminMailSettings, MailEncryption } from "@/lib/mail-types";

export interface MailDraft {
  host: string;
  port: string;
  encryption: MailEncryption;
  username: string;
  /** 只写不读：留空表示不改 */
  password: string;
  fromEmail: string;
  fromName: string;
  codeRequired: boolean;
  /** 用逗号、空格或换行隔开 */
  allowedDomains: string;
  dailyLimit: string;
}

export type MailPatch = Partial<Pick<AdminMailSettings, "host" | "port" | "encryption" | "username" | "fromEmail" | "fromName" | "codeRequired" | "allowedDomains" | "dailyLimit"> & { password: string }>;
export interface MailProblem {
  field: keyof MailDraft;
  text: string;
}

export const encryptionOptions: Array<{ value: MailEncryption; label: string; detail: string }> = [
  { value: "ssl", label: "SSL/TLS", detail: "一连上就加密，465、2465 端口用它" },
  { value: "starttls", label: "STARTTLS", detail: "连上之后再加密，587、2587 端口和阿里云的 80 端口用它" },
  { value: "auto", label: "自动", detail: "按端口判断。服务器不支持加密时，密码会明文传输" },
  { value: "none", label: "不加密（不推荐）", detail: "密码会明文传输，只适合内网里的发信服务器" },
];

export const draftOf = (saved: AdminMailSettings): MailDraft => ({
  host: saved.host, port: String(saved.port), encryption: saved.encryption, username: saved.username, password: "", fromEmail: saved.fromEmail, fromName: saved.fromName,
  codeRequired: saved.codeRequired, allowedDomains: saved.allowedDomains.join("，"), dailyLimit: String(saved.dailyLimit),
});

// ---- 常用服务商 ----

export const customPreset = "custom";
export const presetOptions = [...mailPresets.map(({ key, label }) => ({ value: key, label })), { value: customPreset, label: "自定义" }];

/** 现在填的是哪一家，对不上时是“自定义” */
export const presetOf = ({ encryption, host, port }: MailDraft): (typeof mailPresets)[number] | null =>
  mailPresets.find((preset) => preset.host === host.trim().toLowerCase() && String(preset.port) === port.trim() && preset.encryption === encryption) ?? null;

/** 选了一家之后填好服务器、端口和加密方式。选“自定义”时清空服务器，由管理员自己填 */
export function applyPreset(draft: MailDraft, key: string): MailDraft {
  const preset = mailPresets.find((item) => item.key === key);
  if (!preset) {
    return presetOf(draft) ? { ...draft, host: "" } : draft;
  }
  const { encryption, host, port } = preset;
  const username = key === "resend" ? "resend" : draft.username === "resend" ? "" : draft.username;
  return { ...draft, host, port: String(port), encryption, username };
}

/** 发件邮箱多半与账号相同：没有另外填写过时跟着账号变 */
export function withUsername(draft: MailDraft, username: string): MailDraft {
  const follows = draft.fromEmail === "" || draft.fromEmail === draft.username;
  return { ...draft, username, fromEmail: follows ? (username.includes("@") ? username : "") : draft.fromEmail };
}

// ---- 提交 ----

export const readDomains = (text: string): string[] => [...new Set(text.normalize("NFKC").toLowerCase().split(/[\s,、;]+/).map((item) => item.replace(/^@/, "")).filter(Boolean))];

const wholeNumber = (text: string): number | null => (/^\d{1,9}$/.test(text.normalize("NFKC").trim()) ? Number(text.normalize("NFKC").trim()) : null);
const isSame = (left: unknown, right: unknown): boolean => JSON.stringify(left) === JSON.stringify(right);

/** 只包含改过的字段。多提交发信账号会让管理员白白输入一次密码。填得不对的数字也算改过 */
export function mailPatch(saved: AdminMailSettings, draft: MailDraft): MailPatch {
  const next = {
    host: draft.host.trim().replace(/\.$/, "").toLowerCase(),
    port: wholeNumber(draft.port) ?? 0,
    encryption: draft.encryption,
    username: draft.username.trim(),
    fromEmail: draft.fromEmail.trim().toLowerCase(),
    fromName: draft.fromName.trim(),
    codeRequired: draft.codeRequired,
    allowedDomains: readDomains(draft.allowedDomains),
    dailyLimit: wholeNumber(draft.dailyLimit) ?? 0,
  };
  const changed = Object.entries(next).filter(([field, value]) => !isSame(value, saved[field as keyof typeof next]));
  return { ...Object.fromEntries(changed), ...(draft.password.trim() ? { password: draft.password.trim() } : {}) };
}

/** 改过发信账号：之前的测试不再算数 */
export const changesAccount = (patch: MailPatch): boolean => (["host", "port", "encryption", "username", "password", "fromEmail"] as const).some((field) => patch[field] !== undefined);

/** 改了服务器要重新填密码：测试邮件会把密码发给服务器 */
export const needsNewPassword = (saved: AdminMailSettings, patch: MailPatch): boolean => saved.passwordConfigured && patch.host !== undefined;

/** “注册需要邮箱验证码”现在为什么打不开；可以打开，或已经开着时为 null */
export function codeBlocked(saved: AdminMailSettings, patch: MailPatch): string | null {
  if (saved.codeRequired) return null;
  if (changesAccount(patch)) return "发信设置还没有保存。请先保存，再发送测试邮件，成功之后才能开启。";
  if (saved.missing.length > 0) return `开启之前请先填写并保存：${saved.missing.join("、")}，再成功发送一封测试邮件。`;
  if (!saved.tested) return "开启之前，请先用上面的按钮成功发送一封测试邮件。改过发信设置之后也要重新测试。";
  return saved.broken ? "最近一次发信失败了。请先用上面的按钮重新测试，成功之后再开启。" : null;
}

const isEmail = (text: string): boolean => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(text) && text.length <= 160;

/** 提交前先检查一遍，直接指出是哪一项；没有问题时返回 null */
export function mailProblem(saved: AdminMailSettings, draft: MailDraft): MailProblem | null {
  const patch = mailPatch(saved, draft);
  const problem = (field: MailProblem["field"], text: string): MailProblem => ({ field, text });
  if (patch.host && !/^[a-z0-9_:.-]+$/.test(patch.host)) return problem("host", "只写域名或 IP，不带 http://、端口和空格，例如 smtp.example.com");
  if (patch.host && /^[^:]+:\d+$/.test(patch.host)) return problem("host", "端口请填在旁边的“端口”里");
  if (patch.port !== undefined && (patch.port < 1 || patch.port > 65_535)) return problem("port", "端口需要是 1 到 65535 的整数");
  if (patch.fromEmail && !isEmail(patch.fromEmail)) return problem("fromEmail", "邮箱格式不正确，例如 noreply@example.com");
  if (!patch.password && needsNewPassword(saved, patch) && patch.host !== "") return problem("password", "修改 SMTP 服务器时需要重新填写密码或授权码");
  if (patch.fromName && patch.fromName.length > 60) return problem("fromName", "发件人名称最多 60 个字");
  const domains = patch.allowedDomains ?? [];
  const wrong = domains.find((domain) => !/^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]([a-z0-9-]*[a-z0-9])$/.test(domain));
  if (wrong !== undefined) return problem("allowedDomains", `“${wrong}”不是邮箱域名，只写 @ 后面的部分，例如 qq.com`);
  if (domains.length > mailLimits.domains) return problem("allowedDomains", `最多填写 ${mailLimits.domains} 个域名`);
  if (patch.dailyLimit !== undefined && (patch.dailyLimit < 1 || patch.dailyLimit > mailLimits.dailyLimit)) return problem("dailyLimit", `需要是 1 到 ${mailLimits.dailyLimit} 的整数`);
  const blocked = patch.codeRequired ? codeBlocked(saved, patch) : null;
  return blocked ? problem("codeRequired", blocked) : null;
}
