import { describe, expect, test } from "bun:test";
import { applyPreset, changesAccount, codeBlocked, customPreset, draftOf, encryptionOptions, mailPatch, mailProblem, needsNewPassword, presetOf, presetOptions, readDomains, withUsername } from "../components/admin/mail/mail-form";
import type { MailDraft } from "../components/admin/mail/mail-form";
import { codeSeconds, readCodeInput, registerField } from "../components/auth/register-fields";
import { ApiError } from "../components/client-api";
import { mailAlert, normalizeMailHost, parseMailSettings } from "../lib/mail-settings";
import { mailEncryptions, mailPresets } from "../lib/mail-types";
import type { AdminMailSettings } from "../lib/mail-types";

const empty: AdminMailSettings = {
  host: "", port: 465, encryption: "ssl", username: "", passwordConfigured: false, fromEmail: "", fromName: "", codeRequired: false, allowedDomains: [], dailyLimit: 200,
  missing: ["SMTP 服务器", "账号", "密码或授权码", "发件邮箱"], tested: null, broken: false, sentLast24h: 0, lastSuccessAt: null, lastFailure: null, alert: null,
};
const ready: AdminMailSettings = {
  ...empty, host: "smtp.example.com", username: "a@example.com", passwordConfigured: true, fromEmail: "a@example.com", missing: [], tested: { at: "2026-12-26T00:00:00.000Z", encrypted: true },
};
const edit = (saved: AdminMailSettings, change: Partial<MailDraft>): MailDraft => ({ ...draftOf(saved), ...change });

describe("服务商预设", () => {
  test("要求的几家都有，每一家都能填好三项并认得出来", () => {
    expect(mailPresets.map(({ encryption, host, port }) => [host, port, encryption])).toEqual([
      ["smtp.resend.com", 2465, "ssl"], ["smtpdm.aliyun.com", 80, "starttls"], ["smtpdm.aliyun.com", 465, "ssl"], ["smtp.qq.com", 465, "ssl"], ["smtp.163.com", 465, "ssl"], ["smtp.gmail.com", 465, "ssl"],
      ["smtp-mail.outlook.com", 587, "starttls"],
    ]);
    for (const { key } of mailPresets) {
      expect(presetOf(applyPreset(draftOf(empty), key))?.key).toBe(key);
    }
    expect(presetOptions.at(-1)?.value).toBe(customPreset);
    expect(encryptionOptions.map(({ value }) => value).sort()).toEqual([...mailEncryptions].sort());
  });

  test("Resend 的账号是固定的；换到别家时不留下它。选自定义时清空服务器", () => {
    const resend = applyPreset(draftOf(empty), "resend");
    expect(resend.username).toBe("resend");
    expect(applyPreset(resend, "qq").username).toBe("");
    expect(applyPreset(edit(empty, { username: "me@qq.com" }), "qq").username).toBe("me@qq.com");
    expect(applyPreset(resend, customPreset).host).toBe("");
    expect(applyPreset(edit(empty, { host: "mail.example.com" }), customPreset).host).toBe("mail.example.com");
  });
});

test("发件邮箱跟着账号变，另外填写过就不再跟", () => {
  let draft = draftOf(empty);
  for (const typed of ["m", "me", "me@", "me@qq.com"]) draft = withUsername(draft, typed);
  expect(draft.fromEmail).toBe("me@qq.com");
  expect(withUsername({ ...draft, fromEmail: "noreply@example.com" }, "other@qq.com").fromEmail).toBe("noreply@example.com");
  expect(withUsername(draft, "resend").fromEmail).toBe("");
});

describe("提交", () => {
  test("只提交改过的；改了发信账号的才算账号改动", () => {
    expect(mailPatch(ready, draftOf(ready))).toEqual({});
    const patch = mailPatch(ready, edit(ready, { host: " SMTP.Example.com. ", port: "４６５", dailyLimit: "50", allowedDomains: "@QQ.com，163.com 163.com" }));
    expect(patch).toEqual({ dailyLimit: 50, allowedDomains: ["qq.com", "163.com"] });
    expect(changesAccount(patch)).toBe(false);
    expect(changesAccount(mailPatch(ready, edit(ready, { password: "x" })))).toBe(true);
  });

  test("指出是哪一格", () => {
    const wrong: Array<[Partial<MailDraft>, keyof MailDraft]> = [
      [{ host: "http://smtp.example.com" }, "host"], [{ host: "smtp.other.com:465" }, "host"], [{ port: "0" }, "port"], [{ port: "abc" }, "port"], [{ fromEmail: "abc" }, "fromEmail"],
      [{ host: "smtp.other.com" }, "password"], [{ allowedDomains: "a@b.com" }, "allowedDomains"], [{ dailyLimit: "" }, "dailyLimit"],
    ];
    for (const [change, field] of wrong) expect(mailProblem(ready, edit(ready, change))?.field).toBe(field);
    expect(mailProblem(ready, edit(ready, { host: "smtp.other.com", password: "x" }))).toBeNull();
    expect(needsNewPassword(empty, { host: "smtp.example.com" })).toBe(false);
  });

  test("验证码打不开时说明原因；已经开着的不拦", () => {
    expect(codeBlocked(empty, {})).toContain("SMTP 服务器、账号、密码或授权码、发件邮箱");
    expect(codeBlocked({ ...ready, tested: null }, {})).toContain("成功发送一封测试邮件");
    expect(codeBlocked(ready, { port: 25 })).toContain("还没有保存");
    expect(codeBlocked(ready, {})).toBeNull();
    expect(codeBlocked({ ...ready, broken: true }, {})).toContain("重新测试");
    expect(codeBlocked({ ...ready, codeRequired: true }, { port: 25 })).toBeNull();
    expect(mailProblem(empty, edit(empty, { codeRequired: true }))?.field).toBe("codeRequired");
    expect(mailProblem(ready, edit(ready, { codeRequired: true }))).toBeNull();
  });

  test("域名用各种符号隔开都认", () => {
    expect(readDomains("qq.com, 163.com；gmail.com\n@Example.com、qq.com")).toEqual(["qq.com", "163.com", "gmail.com", "example.com"]);
  });
});

describe("注册表单", () => {
  test("粘贴的验证码只留数字", () => {
    expect(readCodeInput(" 123 456 ")).toBe("123456");
    expect(readCodeInput("验证码是：１２３４５６，10 分钟内有效")).toBe("123456");
  });

  test("错误标在对应的格子", () => {
    expect(registerField("email_taken", null)).toBe("email");
    expect(registerField("email_code_wrong", null)).toBe("emailCode");
    expect(registerField("constructor", null)).toBeNull();
    expect(registerField(null, "email")).toBe("email");
  });

  test("刚刚发过时按服务端说的秒数倒计时", () => {
    const refusal = (body: unknown, code = "email_code_too_soon") => new ApiError("x", 429, code, body);
    expect(codeSeconds(refusal({ resendAfterSeconds: 42 }))).toBe(42);
    expect(codeSeconds(refusal({ resendAfterSeconds: 9_999 }))).toBe(60);
    expect(codeSeconds(refusal(null))).toBe(0);
    expect(codeSeconds(refusal({ resendAfterSeconds: 42 }, "email_code_too_many"))).toBe(0);
    expect(codeSeconds(new TypeError("Failed to fetch"))).toBe(0);
  });
});

test("服务器地址只接受域名和 IP", () => {
  expect(normalizeMailHost(" SMTP.QQ.com. ")).toBe("smtp.qq.com");
  for (const host of ["127.0.0.1", "::1", "localhost", "my_smtp"]) expect(normalizeMailHost(host)).toBe(host);
  for (const host of ["", "smtp://a.com", "a.com:25", "a..b", "-a.com", "a b", "a\r\nb", "a/b"]) expect(normalizeMailHost(host)).toBeNull();
});

test("什么时候提醒管理员", () => {
  const settings = { ...parseMailSettings(null, null), codeRequired: true, dailyLimit: 5 };
  expect(mailAlert(settings, { broken: "连接超时" }, 0)).toContain("连接超时");
  expect(mailAlert({ ...settings, codeRequired: false }, { broken: "连接超时" }, 9)).toBeNull();
  expect(mailAlert(settings, { broken: null }, 0)).toBeNull();
  expect(mailAlert(settings, { broken: null }, 5)).toContain("达到上限");
});
