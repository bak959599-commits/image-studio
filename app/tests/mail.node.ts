// 发信设置、测试邮件和失败原因。
import { randomUUID } from "node:crypto";
import tls from "node:tls";
import { test } from "node:test";
import assert from "node:assert/strict";
import * as db from "../lib/db";
import { headerText } from "../lib/mail-settings";
import { portBlockedHint } from "../lib/mail-types";
import { mailTimeouts } from "../lib/mailer";
import { createCertificate, defaultPass, defaultUser } from "../scripts/mock-smtp-server.mjs";
import { account, addUser, admin, later, mock, outputs, password, port, read, receiveCode, register, requestCode, requireCode, rows, save, sendTest, siteSettings, startMock } from "./fixtures/mail-harness";

test("nothing is configured or required by default", async () => {
  const settings = await read();
  assert.deepEqual(
    { ...settings },
    {
      host: "", port: 465, encryption: "ssl", username: "", passwordConfigured: false, fromEmail: "", fromName: "", codeRequired: false, allowedDomains: [], dailyLimit: 200,
      missing: ["SMTP 服务器", "账号", "密码或授权码", "发件邮箱"], tested: null, broken: false, sentLast24h: 0, lastSuccessAt: null, lastFailure: null, alert: null,
    },
  );
  assert.equal((await siteSettings()).emailCodeRequired, false);
  const refused = await sendTest();
  assert.deepEqual([refused.status, refused.body.code, /请先填写并保存/.test(refused.body.error ?? "")], [400, "invalid_settings", true]);
});

test("the smtp password is never returned, and changing the account needs the admin's own password", async () => {
  const unconfirmed = await save({ ...account(), currentPassword: undefined });
  assert.deepEqual([unconfirmed.status, unconfirmed.body.code], [403, "password_required"]);
  assert.deepEqual([(await save({ ...account(), currentPassword: "wrong" })).body.code, (await read()).host], ["password_incorrect", ""]);

  const saved = await save(account());
  assert.equal(saved.status, 200, saved.body.error);
  assert.equal(saved.body.settings.passwordConfigured, true);
  assert.ok(!JSON.stringify([saved.body, await read(), await siteSettings()]).includes(defaultPass));

  // 逐项修改都要确认；只改发件人名称、上限和域名不用
  for (const change of [{ port: 26 }, { encryption: "ssl" }, { username: "x" }, { fromEmail: "x@mock.test" }, { password: "another-pass" }, { password: defaultPass }, { host: "other.example", password: "p" }]) {
    assert.equal((await save({ ...change, currentPassword: undefined })).body.code, "password_required", JSON.stringify(change));
  }
  assert.equal((await save({ fromName: "小站", dailyLimit: 50, allowedDomains: ["@QQ.com", "qq.com", "163.com"], currentPassword: undefined })).status, 200);
  const settings = await read();
  assert.deepEqual([settings.fromName, settings.dailyLimit, settings.allowedDomains], ["小站", 50, ["qq.com", "163.com"]]);
  // 留空表示不修改
  assert.equal((await save({ password: "", currentPassword: undefined })).status, 200);
  assert.equal(db.getMailSettings().password, defaultPass);
  // 日志里有谁改了哪几项，没有值
  assert.ok(outputs.some((line) => /mail settings changed by admin@example\.test: .*password/.test(line)));
});

test("pointing the settings at another server needs the smtp password again", async () => {
  await save(account());
  const other = await startMock();
  const moved = await save({ host: "localhost", port: other.port });
  assert.deepEqual([moved.status, moved.body.code], [400, "mail_password_needed"]);
  assert.equal((await save({ host: "localhost", port: other.port, password: defaultPass })).status, 200);
});

test("members and newly promoted admins cannot change the account", async () => {
  const member = addUser("member");
  const fresh = addUser("fresh", "admin");
  assert.equal((await save(account(), member)).status, 403);
  assert.equal((await sendTest("a@example.test", member)).status, 403);
  assert.equal((await save(account(), fresh)).body.code, "admin_too_new");
  assert.equal((await save({ dailyLimit: 10 }, fresh)).status, 200);
});

test("invalid settings are refused with the reason", async () => {
  const cases: Array<[object, RegExp]> = [
    [{ host: "http://smtp.example.com" }, /只写域名或 IP/],
    [{ host: "smtp.example.com:465" }, /只写域名或 IP/],
    [{ host: "a b" }, /只写域名或 IP/],
    [{ port: 0 }, /端口至少是 1/],
    [{ port: 65_536 }, /端口不能超过 65535/],
    [{ encryption: "tls1" }, /请选择加密方式/],
    [{ username: "a\r\nMAIL FROM:<x@y.z>" }, /不能包含换行/],
    [{ password: "a\nb" }, /不能包含换行/],
    [{ fromEmail: "a@b.test\r\nBcc: x@y.z" }, /发件邮箱格式不正确/],
    [{ fromName: "a\r\nBcc: x@y.z" }, /不能包含换行/],
    [{ allowedDomains: ["not a domain"] }, /邮箱域名格式不正确/],
    [{ dailyLimit: 0 }, /至少是 1/],
  ];
  for (const [change, reason] of cases) {
    const { body, status } = await save(change);
    assert.equal(status, 400, JSON.stringify(change));
    assert.match(body.error, reason);
  }
});

test("a test mail goes out through the saved settings", async () => {
  db.setAppSetting("site_title", "测试 & 小站");
  await save(account());
  const { body } = await sendTest("Someone@Example.test");
  assert.deepEqual(body.result, { sent: true, to: "someone@example.test", encrypted: false });
  assert.deepEqual([body.settings.tested?.encrypted, body.settings.lastSuccessAt !== null, body.settings.lastFailure], [false, true, null]);
  const [mail] = mock.messages;
  assert.deepEqual(mail.envelope, { from: "sender@mock.test", to: ["someone@example.test"] });
  assert.equal(mail.subject, "测试 & 小站 测试邮件");
  assert.equal(mail.from, "测试 & 小站 <sender@mock.test>");
  assert.match(mail.html, /测试 &#38; 小站/);
  assert.ok(mail.headers.some(([name, value]) => name === "Auto-Submitted" && value === "auto-generated"));
});

test("every kind of failure is explained in Chinese, and the server's words never leak secrets", async () => {
  await save(account());
  const failWith = async (control: Parameters<typeof mock.setControl>[0]): Promise<string> => {
    mock.setControl({ echo: true, ...control });
    const { body, status } = await sendTest();
    assert.equal(status, 200);
    assert.equal(body.result.sent, false);
    const reason = body.result.sent ? "" : body.result.reason;
    assert.equal(body.settings.lastFailure?.reason, reason);
    assert.equal(body.settings.tested, null);
    assert.ok(outputs.some((line) => line.startsWith("mail failed (test)") && line.includes(reason)));
    return reason;
  };
  const auth = await failWith({ mode: "auth" });
  assert.match(auth, /账号或密码不对.*授权码.*服务器的答复：535.*password=\*\*\* plain=\*\*\*/);
  assert.match(await failWith({ mode: "sender" }), /发件地址被拒绝.*553/);
  assert.match(await failWith({ mode: "recipient" }), /收件地址被拒绝.*550/);
  assert.match(await failWith({ mode: "content" }), /拒收了这封邮件.*554/);
  assert.match(await failWith({ mode: "busy" }), /暂时不接收.*451/);
  assert.match(await failWith({ mode: "drop" }), /连接中途断开/);
  Object.assign(mailTimeouts, { connect: 400, greeting: 200, idle: 300, total: 900 });
  assert.ok((await failWith({ mode: "silent" })).includes(portBlockedHint));
  assert.match(await failWith({ mode: "hang" }), /没有等到它的确认/);
});

test("a server that cannot be reached is explained, and the whole attempt has a deadline", async () => {
  Object.assign(mailTimeouts, { connect: 500, greeting: 300, idle: 400, total: 1_000 });
  await save(account({ port: 1 }));
  const refused = await sendTest();
  assert.ok(!refused.body.result.sent && /连接被拒绝/.test(refused.body.result.reason) && refused.body.result.reason.includes(portBlockedHint), JSON.stringify(refused.body.result));

  await save(account({ host: `${randomUUID()}.invalid` }));
  const startedAt = performance.now();
  const missing = await sendTest();
  assert.ok(!missing.body.result.sent, "不存在的服务器不应该发送成功");
  assert.ok(performance.now() - startedAt < 3_000);

  // 每一步都很慢、单独看都没有超时的服务器，由总时间限制
  mailTimeouts.idle = 5_000;
  await save(account());
  mock.setControl({ mode: "hang" });
  const before = performance.now();
  assert.equal((await sendTest()).body.result.sent, false);
  assert.ok(performance.now() - before < 2_000);
});

test("encryption: certificates are checked, and the result says whether the connection was encrypted", async () => {
  const [starttls, implicit, expired, otherName, plainOnly] = [
    await startMock({ tls: "starttls", authNeedsTls: true }), await startMock({ tls: "ssl" }), await startMock({ tls: "ssl", certificate: createCertificate({ validDays: -1 }) }),
    await startMock({ tls: "ssl", certificate: createCertificate({ names: ["mail.other.test"] }) }), await startMock({ authNeedsTls: true }),
  ];
  // 每个管理员 10 分钟只能测试 10 次，两个人轮流
  const testers = [admin, addUser("second", "admin")];
  const attempt = async (extra: object) => {
    assert.equal((await save(account(extra))).status, 200);
    testers.reverse();
    const { result } = (await sendTest("admin@example.test", testers[0])).body;
    return result.sent ? (result.encrypted ? "encrypted" : "plain") : result.reason;
  };
  // 自签名证书不受信任：不能把密码发过去
  assert.match(await attempt({ host: "localhost", port: starttls.port, encryption: "starttls" }), /证书有问题/);
  assert.match(await attempt({ host: "localhost", port: implicit.port, encryption: "ssl" }), /证书有问题/);
  assert.ok(starttls.mock.sessions.concat(implicit.mock.sessions).flat().every((command) => !command.startsWith("AUTH")));

  const trusted = tls.getCACertificates("default");
  tls.setDefaultCACertificates([...trusted, ...[starttls, implicit, expired, otherName].map(({ mock: { certificate } }) => certificate?.cert ?? "")]);
  try {
    assert.equal(await attempt({ host: "localhost", port: starttls.port, encryption: "starttls" }), "encrypted");
    assert.equal(await attempt({ host: "localhost", port: starttls.port, encryption: "auto" }), "encrypted");
    assert.equal(await attempt({ host: "localhost", port: implicit.port, encryption: "ssl" }), "encrypted");
    assert.match(await attempt({ host: "localhost", port: expired.port, encryption: "ssl" }), /已经过期/);
    assert.match(await attempt({ host: "localhost", port: otherName.port, encryption: "ssl" }), /域名与服务器地址不符/);
    assert.equal(starttls.mock.messages[0].encrypted, true);
  } finally {
    tls.setDefaultCACertificates(trusted);
  }
  // 选了 STARTTLS 而服务器没有：不能退回明文
  assert.match(await attempt({ port, encryption: "starttls" }), /没有建立起加密连接/);
  assert.ok(mock.sessions.flat().every((command) => !command.startsWith("AUTH")));
  assert.match(await attempt({ port, encryption: "ssl" }), /没有建立起加密连接/);
  assert.equal(await attempt({ port, encryption: "auto" }), "plain");
  assert.match(await attempt({ port: plainOnly.port, encryption: "none" }), /没有提供账号密码登录.*没有加密/);
});

test("codes can only be required after the saved settings have sent a test mail", async () => {
  const enable = () => save({ codeRequired: true });
  const incomplete = await enable();
  assert.deepEqual([incomplete.status, /还需要填写：SMTP 服务器/.test(incomplete.body.error)], [400, true]);
  // 一次提交里既填设置又打开也不行
  const together = await save({ ...account(), codeRequired: true });
  assert.deepEqual([together.body.code, /请先保存，再发送测试邮件/.test(together.body.error), (await read()).host], ["mail_not_tested", true, ""]);
  await save(account());
  assert.equal((await enable()).body.code, "mail_not_tested");
  mock.setControl({ mode: "auth" });
  await sendTest();
  assert.equal((await enable()).body.code, "mail_not_tested");
  mock.setControl({});
  await sendTest();
  assert.equal((await save({ codeRequired: true, currentPassword: undefined })).body.code, "password_required");
  assert.equal((await enable()).status, 200);
  assert.equal((await siteSettings()).emailCodeRequired, true);
  // 关闭不需要密码
  assert.equal((await save({ codeRequired: false, currentPassword: undefined })).status, 200);

  // 改了其中任何一项，之前的测试不算数；改回来仍然算数。改发件人名称和上限没有影响
  for (const change of [{ port: port + 1 }, { encryption: "auto" }, { username: "other@mock.test" }, { password: "another-pass" }, { fromEmail: "other@mock.test" }, { host: "localhost", password: defaultPass }]) {
    assert.equal((await save(change)).body.settings.tested, null, JSON.stringify(change));
    assert.equal((await enable()).body.code, "mail_not_tested");
    assert.notEqual((await save(account())).body.settings.tested, null);
  }
  await save({ fromName: "别的名字", dailyLimit: 3 });
  assert.equal((await enable()).status, 200);
});

test("while codes are required, a changed account is tested before it is saved", async () => {
  await requireCode();
  const saved = db.getMailSettings();
  // 新的密码不对：什么都没有保存，原来的继续能用
  const broken = await save({ password: "expired-pass" });
  assert.deepEqual([broken.status, broken.body.code], [400, "mail_test_failed"]);
  assert.match(broken.body.error, /没有保存.*admin@example\.test.*账号或密码不对/);
  assert.deepEqual(db.getMailSettings(), saved);
  assert.equal((await read()).alert, null);
  await register("one@example.test", await receiveCode("one@example.test"));

  const next = await startMock({ user: "next@mock.test", pass: "next-pass" });
  const moved = await save({ host: "localhost", port: next.port, username: "next@mock.test", password: "next-pass", fromEmail: "next@mock.test", testTo: "boss@example.test" });
  assert.equal(moved.status, 200, moved.body.error);
  assert.deepEqual(next.mock.messages.map(({ envelope }) => envelope.to), [["boss@example.test"]]);
  assert.deepEqual([moved.body.settings.codeRequired, moved.body.settings.tested !== null], [true, true]);

  // 开着的时候不能清空；先关闭就可以
  assert.match((await save({ username: "" })).body.error, /还需要填写：账号/);
  assert.equal((await save({ username: "", codeRequired: false })).status, 200);
});

test("a test that finishes after the settings changed does not count for the new ones", async () => {
  await save(account());
  const pending = sendTest();
  await save(account({ fromEmail: "changed@mock.test" }));
  await pending;
  assert.equal((await read()).tested, null);
  // 失败也一样：不能说成是新的这一套坏了
  Object.assign(mailTimeouts, { greeting: 300 });
  mock.setControl({ mode: "silent" });
  const failing = sendTest();
  await save(account());
  assert.equal((await failing).body.result.sent, false);
  assert.deepEqual([(await read()).broken, (await read()).lastFailure !== null], [false, true]);
});

test("the admin is told when codes are required but mail is broken", async () => {
  await requireCode();
  mock.setControl({ mode: "auth", echo: true });
  assert.equal((await requestCode("a@example.test")).status, 503);
  const broken = await read();
  assert.match(broken.alert ?? "", /最近发信失败了.*账号或密码不对/);
  // 之后有人填了不存在的地址，不能把这个提醒盖掉
  mock.setControl({ mode: "recipient" });
  assert.equal((await requestCode("b@example.test")).body.code, "email_rejected");
  const current = await read();
  assert.deepEqual([current.alert, current.broken, /收件地址被拒绝/.test(current.lastFailure?.reason ?? "")], [broken.alert, true, true]);
  // 发信坏着的时候，别的设置照样能改；关掉之后，要重新测试成功才能再打开
  assert.equal((await save({ dailyLimit: 100 })).status, 200);
  await save({ codeRequired: false });
  assert.equal((await read()).alert, null);
  const reopened = await save({ codeRequired: true });
  assert.deepEqual([reopened.body.code, /最近一次发信失败了/.test(reopened.body.error)], ["mail_not_tested", true]);
  mock.setControl({});
  await sendTest();
  assert.equal((await save({ codeRequired: true })).status, 200);
  await receiveCode("c@example.test");
  assert.deepEqual([(await read()).alert, (await read()).broken], [null, false]);
  await save({ dailyLimit: 1 });
  assert.match((await read()).alert ?? "", /达到上限/);
  await save({ codeRequired: false });
  assert.equal((await read()).alert, null);
});

test("whether only one recipient is affected is read from the server's words, not just the step", async () => {
  await requireCode();
  const alerts = async (reply: string, name: string = randomUUID()): Promise<[string, boolean]> => {
    mock.setControl({});
    await sendTest();
    mock.setControl({ mode: "recipient", reply });
    const { body } = await requestCode(`${name}@example.test`);
    return [body.code, (await read()).alert !== null];
  };
  // 访客自己填的地址里有这些词，不能因此误报
  assert.deepEqual(await alerts("550 5.1.1 <Sender-relay@example.test>: User unknown", "sender-relay"), ["email_rejected", false]);
  // 收件域名不存在时，Postfix 给的是 4xx
  assert.deepEqual(await alerts("450 4.1.2 <x@example.test>: Recipient address rejected: Domain not found"), ["email_rejected", false]);
  assert.deepEqual(await alerts("550 5.1.1 User unknown"), ["email_rejected", false]);
  // 到了收件人这一步才检查发件人
  assert.deepEqual(await alerts("553 5.7.1 <sender@mock.test>: Sender address rejected: not owned by user"), ["mail_failed", true]);
  assert.deepEqual(await alerts("452 4.5.3 daily quota exceeded"), ["mail_failed", true]);
});

test("test mails are limited for each admin", async () => {
  await save(account());
  const statuses: number[] = [];
  for (let index = 0; index < 11; index += 1) statuses.push((await sendTest()).status);
  assert.deepEqual(statuses, [...Array<number>(10).fill(200), 429]);
  await later(11 * 60_000, async () => assert.equal((await sendTest()).status, 200));
});

test("names cannot add mail headers", async () => {
  const evil = "站点\r\nBcc: victim@example.test\u2028\u0000\u202e结尾";
  assert.equal(headerText(evil), "站点 Bcc: victim@example.test 结尾");
  await requireCode();
  // 站点名称的校验不禁止换行，发件人名称则直接写进数据库
  db.setAppSetting("site_title", evil);
  await receiveCode("a@example.test");
  db.setAppSetting("mail_settings", JSON.stringify({ ...JSON.parse(db.getAppSetting("mail_settings") ?? "{}"), fromName: evil }));
  await receiveCode("b@example.test");
  for (const { envelope, headers, raw } of mock.messages) {
    assert.equal(envelope.to.length, 1);
    assert.ok(headers.every(([name]) => ["From", "To", "Subject", "Auto-Submitted", "Message-ID", "Date", "MIME-Version", "Content-Type"].includes(name)), JSON.stringify(headers));
    assert.ok(!/^Bcc/im.test(raw.slice(0, raw.indexOf("\r\n\r\n"))));
  }
});

test("settings survive damaged content and the account is stored apart from the password", async () => {
  await save(account());
  const [{ value }] = rows("SELECT value FROM app_settings WHERE key = 'mail_settings'");
  assert.ok(!String(value).includes(defaultPass) && String(value).includes(defaultUser));
  db.setAppSetting("mail_settings", "{broken");
  db.setAppSetting("mail_status", "null");
  assert.equal((await read()).codeRequired, false);
  assert.ok(password && admin);
});
