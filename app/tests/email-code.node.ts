// 注册时的邮箱验证码：发送的各项限制、核对、与创建账号的事务，以及关闭时注册与原来一致。
import { test } from "node:test";
import assert from "node:assert/strict";
import * as usersRoute from "../app/api/admin/users/route";
import * as loginRoute from "../app/api/auth/login/route";
import { appConfig } from "../lib/config";
import * as db from "../lib/db";
import { cleanupEmailCodes } from "../lib/email-code-cleanup";
import { runMaintenance } from "../lib/maintenance";
import { mailTimeouts } from "../lib/mailer";
import { account, addUser, admin, emptyDatabase, freshAddress, later, mock, password, receiveCode, register, requestCode, requireCode, rows, run, save, send, sendTest, siteSettings, wrongCode } from "./fixtures/mail-harness";

const minute = 60_000;
const users = () => rows("SELECT email FROM users WHERE id <> ? ORDER BY rowid", admin).map(({ email }) => email);

test("while codes are off, registration works exactly as before and no mail can be requested", async () => {
  const created = await register("New@Example.test");
  assert.deepEqual([created.status, created.body.user.email, created.body.user.role, created.cookie !== null], [201, "new@example.test", "member", true]);
  // 多带了验证码也不影响
  assert.equal((await register("second@example.test", "000000")).status, 201);
  const again = await register("new@example.test");
  assert.deepEqual([again.status, again.body], [409, { error: "该邮箱已注册" }]);
  const refused = await requestCode("third@example.test");
  assert.deepEqual([refused.status, refused.body.code], [400, "email_code_disabled"]);
  // 发信设置填好了、只是没有打开，也一样
  await save(account());
  await sendTest();
  mock.messages.length = 0;
  assert.equal((await requestCode("third@example.test")).body.code, "email_code_disabled");
  assert.deepEqual([mock.messages.length, rows("SELECT * FROM email_codes")], [0, []]);
  assert.equal((await register("third@example.test")).status, 201);
});

test("a code is mailed, stored only as a hash, and registers one account", async () => {
  await requireCode();
  db.setAppSetting("site_title", "小站");
  const missing = await register("a@example.test");
  assert.deepEqual([missing.status, missing.body.code], [400, "email_code_required"]);

  const requested = await requestCode(" A@Example.test ");
  assert.deepEqual([requested.status, requested.body], [200, { resendAfterSeconds: 60, expiresInMinutes: 10 }]);
  const [mail] = mock.messages;
  const code = String(mail.code);
  assert.match(code, /^\d{6}$/);
  assert.equal(mail.subject, `小站 注册验证码：${code}`);
  assert.deepEqual(mail.envelope.to, ["a@example.test"]);
  for (const body of [mail.text, mail.html]) {
    assert.ok(body.includes(code) && body.includes("10 分钟内有效") && body.includes("不是你本人操作，请忽略"), body);
  }
  const [stored] = rows("SELECT * FROM email_codes");
  assert.ok(!Object.entries(stored).some(([name, value]) => name !== "id" && String(value).includes(code)));
  assert.match(String(stored.code_hash), /^[0-9a-f]{64}$/);

  // 全角数字和空格也认
  const typed = `${code.slice(0, 3)} ${[...code.slice(3)].map((digit) => String.fromCharCode(digit.charCodeAt(0) + 0xfee0)).join("")}`;
  const created = await register("A@example.test", typed);
  assert.deepEqual([created.status, created.body.user?.role], [201, "member"], created.body.error);
  assert.deepEqual(users(), ["a@example.test"]);
  // 用过之后立即作废
  db.deleteUser(created.body.user.id);
  assert.equal((await register("a@example.test", code)).body.code, "email_code_expired");
});

test("a code belongs to one address", async () => {
  await requireCode();
  const code = await receiveCode("a@example.test");
  assert.equal((await register("b@example.test", code)).body.code, "email_code_expired");
  assert.equal((await register("a@example.test", code)).status, 201);
});

test("five wrong tries void a code; malformed input does not count", async () => {
  await requireCode();
  const code = await receiveCode("a@example.test");
  for (const input of ["", "12345", "abcdef", "1234567"]) {
    assert.equal((await register("a@example.test", input)).status, 400);
  }
  for (const left of [4, 3, 2, 1]) {
    const { body } = await register("a@example.test", wrongCode(code, left));
    assert.deepEqual([body.code, body.error], ["email_code_wrong", `验证码不正确，还可以再试 ${left} 次`]);
  }
  const fifth = await register("a@example.test", wrongCode(code));
  assert.deepEqual([fifth.body.code, /已经作废，请重新发送/.test(fifth.body.error)], ["email_code_expired", true]);
  assert.equal((await register("a@example.test", code)).body.code, "email_code_expired");
  await later(minute, async () => assert.equal((await register("a@example.test", await receiveCode("a@example.test"))).status, 201));
});

test("wrong tries sent at the same time are all counted", async () => {
  await requireCode();
  const code = await receiveCode("a@example.test");
  const results = await Promise.all(Array.from({ length: 20 }, (_, index) => register("a@example.test", index === 19 ? code : wrongCode(code, index + 1))));
  assert.deepEqual([results.filter(({ body }) => body.code === "email_code_wrong").length, results.filter(({ status }) => status === 201).length], [4, 0]);
  assert.equal(rows("SELECT failed_attempts AS n FROM email_codes")[0].n, 5);
});

test("codes expire after ten minutes", async () => {
  await requireCode();
  const [first, second] = [await receiveCode("a@example.test"), await receiveCode("b@example.test")];
  await later(9.9 * minute, async () => assert.equal((await register("a@example.test", first)).status, 201));
  await later(10.1 * minute, async () => assert.equal((await register("b@example.test", second)).body.code, "email_code_expired"));
});

test("sending again voids the earlier code", async () => {
  await requireCode();
  const first = await receiveCode("a@example.test");
  await later(61_000, async () => {
    const second = await receiveCode("a@example.test");
    if (second === first) return; // 百万分之一
    assert.equal((await register("a@example.test", first)).body.code, "email_code_wrong");
    assert.equal((await register("a@example.test", second)).status, 201);
  });
});

test("one address: once a minute and five times an hour, also when requested at the same time", async () => {
  await requireCode();
  const burst = await Promise.all(Array.from({ length: 6 }, () => requestCode("a@example.test")));
  assert.deepEqual(burst.map(({ status }) => status).sort(), [200, 429, 429, 429, 429, 429]);
  const refused = burst.find(({ status }) => status === 429);
  assert.deepEqual([refused?.body.code, refused?.body.resendAfterSeconds], ["email_code_too_soon", 60]);
  assert.equal(mock.messages.length, 1);
  for (const index of [1, 2, 3, 4]) {
    await later(index * 61_000, async () => assert.equal((await requestCode("A@example.test")).status, 200));
  }
  await later(5 * 61_000, async () => {
    const { body, status } = await requestCode("a@example.test");
    assert.deepEqual([status, body.code], [429, "email_code_too_many"]);
    assert.match(body.error, /一小时内最多获取 5 次.*约 55 分钟后/);
    assert.equal((await requestCode("other@example.test")).status, 200);
  });
  await later(61 * minute, async () => assert.equal((await requestCode("a@example.test")).status, 200));
});

test("one source: ten requests an hour, including those for registered addresses", async () => {
  await requireCode();
  addUser("taken");
  const ip = freshAddress();
  const taken = await requestCode("Taken@example.test", { ip });
  assert.deepEqual([taken.status, taken.body.error], [409, "该邮箱已注册"]);
  assert.equal(mock.messages.length, 0);
  for (let index = 0; index < 9; index += 1) assert.equal((await requestCode(`u${index}@example.test`, { ip })).status, 200);
  const refused = await requestCode("u9@example.test", { ip });
  assert.deepEqual([refused.status, /获取验证码过于频繁/.test(refused.body.error)], [429, true]);
  assert.equal((await requestCode("taken@example.test", { ip })).status, 429);
  assert.equal((await requestCode("u9@example.test")).status, 200);
});

test("the whole site stops at the daily limit", async () => {
  await requireCode({ dailyLimit: 3 });
  // 测试邮件不算在内
  for (const name of ["a", "b", "c"]) assert.equal((await requestCode(`${name}@example.test`)).status, 200);
  const refused = await requestCode("d@example.test");
  assert.deepEqual([refused.status, refused.body.code, mock.messages.length], [429, "email_code_daily_limit", 3]);
  // 清理旧记录不会把今天的总数清掉
  await later(23 * 60 * minute, async () => {
    assert.equal(cleanupEmailCodes(), 0);
    assert.equal((await requestCode("d@example.test")).body.code, "email_code_daily_limit");
  });
  await later(24.1 * 60 * minute, async () => assert.equal((await requestCode("d@example.test")).status, 200));
  await later(49 * 60 * minute, async () => {
    await runMaintenance();
    assert.equal(rows("SELECT * FROM email_codes").length, 1);
  });
});

test("one code cannot create two accounts, and concurrent registrations leave exactly one", async () => {
  await requireCode();
  const code = await receiveCode("a@example.test");
  const results = await Promise.all(Array.from({ length: 6 }, () => register("a@example.test", code)));
  assert.deepEqual(results.map(({ status }) => status).sort(), [201, 409, 409, 409, 409, 409]);
  assert.deepEqual(users(), ["a@example.test"]);
  assert.equal(rows("SELECT * FROM sessions WHERE user_id = (SELECT id FROM users WHERE email = 'a@example.test')").length, 1);
});

test("if the account cannot be created, the code is still good", async () => {
  await requireCode();
  const code = await receiveCode("a@example.test");
  run("CREATE TRIGGER broken BEFORE INSERT ON sessions WHEN (SELECT email FROM users WHERE id = NEW.user_id) = 'a@example.test' BEGIN SELECT RAISE(ABORT, 'disk trouble'); END");
  const failed = await register("a@example.test", code);
  assert.deepEqual([failed.status, failed.body.error], [500, "服务器处理失败"]);
  assert.deepEqual(users(), []); // 账号也没有留下
  run("DROP TRIGGER broken");
  assert.equal((await register("a@example.test", code)).status, 201);
});

test("a code replaced or a setting changed while the password is being hashed is noticed", async () => {
  await requireCode();
  const code = await receiveCode("a@example.test");
  const pending = register("a@example.test", code);
  // 第一次核对已经通过，还没有写入
  await new Promise((resolve) => setTimeout(resolve, 10));
  run("UPDATE email_codes SET closed_at = '2026-01-01T00:00:00.000Z'");
  assert.equal((await pending).body.code, "email_code_expired");

  await save({ codeRequired: false });
  const without = register("b@example.test");
  await new Promise((resolve) => setTimeout(resolve, 10));
  run("UPDATE app_settings SET value = json_set(value, '$.codeRequired', json('true')) WHERE key = 'mail_settings'");
  assert.equal((await without).body.code, "email_code_required");
  assert.deepEqual(users(), []);
});

test("a failed mail tells the visitor only that much, and does not use up a try", async () => {
  await requireCode();
  const first = await receiveCode("a@example.test");
  await later(61_000, async () => {
    mock.setControl({ mode: "content", echo: true });
    const failed = await requestCode("a@example.test");
    assert.deepEqual([failed.status, failed.body], [503, { error: "验证码邮件没有发出去，请稍后再试", code: "mail_failed" }]);
    mock.setControl({ mode: "recipient" });
    const rejected = await requestCode("a@example.test");
    assert.deepEqual([rejected.status, rejected.body.code, /请检查是否写对/.test(rejected.body.error)], [400, "email_rejected", true]);
    assert.equal(rows("SELECT * FROM email_codes").length, 1);
    // 没有发出去新的，之前那个还能用；恢复之后马上可以再发
    mock.setControl({});
    assert.equal((await requestCode("a@example.test")).status, 200);
    run("DELETE FROM email_codes WHERE rowid = (SELECT MAX(rowid) FROM email_codes)");
    assert.equal((await register("a@example.test", first)).status, 201);
  });
});

test("when the server never confirms, the code that may still arrive works", async () => {
  await requireCode();
  Object.assign(mailTimeouts, { idle: 200, total: 1_000 });
  mock.setControl({ mode: "hang" });
  const unsure = await requestCode("a@example.test");
  assert.deepEqual([unsure.status, unsure.body.code], [503, "mail_unconfirmed"]);
  assert.equal((await requestCode("a@example.test")).body.code, "email_code_too_soon");
  assert.equal((await register("a@example.test", mock.messages[0].code)).status, 201);
});

test("no mail while registration is closed", async () => {
  await requireCode();
  const code = await receiveCode("a@example.test");
  db.setAppSetting("registration_enabled", "false");
  const refused = await requestCode("b@example.test");
  assert.deepEqual([refused.status, refused.body.code, mock.messages.length], [403, "registration_closed", 1]);
  assert.equal((await register("a@example.test", code)).status, 403);
});

test("only the allowed domains can register", async () => {
  await requireCode({ allowedDomains: ["example.test", "@Corp.example"] });
  const refused = await requestCode("a@gmail.example");
  assert.deepEqual([refused.status, refused.body.code, refused.body.error], [400, "email_domain_not_allowed", "本站只允许用这些邮箱注册：@example.test、@corp.example"]);
  // 子域名、只有结尾相同的都不算
  for (const email of ["a@mail.example.test", "a@notexample.test", "example.test@evil.test"]) {
    assert.equal((await requestCode(email)).body.code, "email_domain_not_allowed", email);
  }
  assert.equal((await register("a@corp.example", await receiveCode("a@corp.example"))).status, 201);
  // 不要求验证码时也限制
  await save({ codeRequired: false });
  assert.equal((await register("a@gmail.example")).body.code, "email_domain_not_allowed");
  assert.equal((await register("b@example.test")).status, 201);
});

test("the first admin, accounts made by admins, and signing in need no code", async () => {
  await requireCode({ allowedDomains: ["corp.example"] });
  const made = await send(usersRoute.POST, admin, { body: { email: "made@example.test", name: "成员", password: "member-password", role: "member", groupId: null, monthlyQuota: null } });
  assert.equal(made.status, 201, made.body.error);
  assert.equal((await send(loginRoute.POST, null, { body: { email: "made@example.test", password: "member-password" } })).status, 200);
  assert.equal((await send(loginRoute.POST, null, { body: { email: "admin@example.test", password } })).status, 200);

  const settings = db.getAppSetting("mail_settings") ?? "";
  emptyDatabase();
  db.setAppSetting("mail_settings", settings);
  appConfig.adminBootstrapToken = "test-bootstrap";
  assert.deepEqual([(await siteSettings()).emailCodeRequired, (await requestCode("first@example.test")).body.code], [false, "email_code_disabled"]);
  assert.equal((await register("first@example.test")).status, 403);
  const first = await register("first@example.test", undefined, { bootstrapToken: "test-bootstrap" });
  assert.deepEqual([first.status, first.body.user.role], [201, "admin"]);
  // 之后的就需要了
  assert.equal((await siteSettings()).emailCodeRequired, true);
  assert.equal((await register("second@corp.example")).body.code, "email_code_required");
});
