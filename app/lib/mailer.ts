// 怎么发一封邮件。目前只有 SMTP；以后要加别的发信方式，实现 Mailer 再在 lib/mail.ts 的 mailerFor 里选用即可。
// 不读数据库，也不记录结果：那些在 lib/mail.ts。
import { connect } from "node:net";
import { Readable } from "node:stream";
import MailComposer from "nodemailer/lib/mail-composer";
import SMTPConnection from "nodemailer/lib/smtp-connection";
import type { SmtpAccount } from "./mail-settings";
import { headerText } from "./mail-settings";
import { portBlockedHint } from "./mail-types";

export interface MailMessage {
  to: string;
  fromName: string;
  subject: string;
  text: string;
  html: string;
  /** 邮件里不能出现在日志和失败原因里的内容，例如验证码：有的服务器会把邮件内容写进拒收的答复 */
  secrets?: string[];
}

export interface Mailer {
  /** 失败时抛出 MailError */
  send(message: MailMessage): Promise<{ encrypted: boolean }>;
}

export type MailFailureKind = "recipient" | "sender" | "auth" | "timeout" | "connect" | "dns" | "certificate" | "encryption" | "refused";

export class MailError extends Error {
  constructor(
    readonly kind: MailFailureKind,
    /** 给管理员看的中文原因，可能带有服务器的原话。不能给普通访客看 */
    reason: string,
    /** 邮件已经整封交给服务器，只是没有等到答复：对方仍有可能收到 */
    readonly maybeSent = false,
  ) {
    super(reason);
  }
}

/** 从查询域名到发完一共最多 15 秒。写成对象是为了测试时能缩短 */
export const mailTimeouts = { connect: 10_000, greeting: 8_000, idle: 12_000, total: 15_000 };

interface SmtpError extends Error {
  /** nodemailer 归类后的代码，originalCode 是 Node 原来的；连接阶段的错误没有归类，code 就是 Node 的 */
  code?: string;
  originalCode?: string;
  command?: string;
  response?: string;
  responseCode?: number;
  timeoutType?: string;
}

/** 自动：这几个端口一连上就要加密，其余的先明文连上，服务器支持就切换成加密 */
const isImplicitTls = ({ encryption, port }: SmtpAccount): boolean => encryption === "ssl" || (encryption === "auto" && [465, 994, 2465].includes(port));

export const smtpMailer = (account: SmtpAccount): Mailer => ({
  async send(message) {
    const { fromEmail, password, username } = account;
    const composed = await new MailComposer({
      from: { name: headerText(message.fromName), address: headerText(fromEmail, 200) },
      to: { name: "", address: headerText(message.to, 200) },
      subject: headerText(message.subject, 200),
      text: message.text,
      html: message.html,
      headers: { "Auto-Submitted": "auto-generated" }, // 不要让对方的自动回复再发回来
      disableFileAccess: true,
      disableUrlAccess: true,
    }).compile().build();
    const secrets = [password, Buffer.from(password).toString("base64"), Buffer.from(`\0${username}\0${password}`).toString("base64"), ...(message.secrets ?? [])];
    return deliver(account, message.to, composed, secrets);
  },
});

/**
 * 直连发信服务器，不经过网站访问上游用的代理。
 * 先自己连上再交给 nodemailer：它自己连接时直接向 DNS 服务器查询，不看 hosts 文件；有的网络拦截这种查询，会一直等到超时。
 */
function deliver(account: SmtpAccount, to: string, composed: Buffer, secrets: string[]): Promise<{ encrypted: boolean }> {
  const { encryption, fromEmail: from, host, password, port, username } = account;
  return new Promise((resolve, reject) => {
    // 一个域名有几个地址时逐个尝试。默认每个只等 0.25 秒，跨国连接不够
    const socket = connect({ host, port, autoSelectFamilyAttemptTimeout: 3_000 });
    let connection: SMTPConnection | null = null;
    let settled = false;
    let submitted = false;
    const finish = (error?: Error | null): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(connectTimer);
      clearTimeout(totalTimer);
      const encrypted = connection?.secure ?? false;
      connection?.close();
      if (error) {
        socket.destroy();
        reject(explain(error, { to, secrets, submitted, encrypted }));
      } else {
        resolve({ encrypted });
      }
    };
    const failure = (code: string) => (): void => finish(Object.assign(new Error(code), { code }));
    const connectTimer = setTimeout(failure("ETIMEDOUT"), mailTimeouts.connect);
    const totalTimer = setTimeout(failure("ETIMEDOUT"), mailTimeouts.total);

    const talk = (): void => {
      const smtp = new SMTPConnection({
        connection: socket, host, port, secure: isImplicitTls(account), requireTLS: encryption === "starttls", ignoreTLS: encryption === "none",
        connectionTimeout: mailTimeouts.connect, greetingTimeout: mailTimeouts.greeting, socketTimeout: mailTimeouts.idle,
      });
      connection = smtp;
      smtp.on("error", finish);
      smtp.on("end", failure("ECONNECTION"));
      smtp.connect((connectError) => {
        if (connectError) {
          return finish(connectError);
        }
        // 没有说支持登录的服务器，不能把密码发过去
        if (!smtp.allowsAuth) {
          return failure("ENOAUTH")();
        }
        smtp.login({ user: username, pass: password }, (loginError) => {
          if (loginError) {
            return finish(loginError);
          }
          // 用流而不是整块内容：读完了才说明服务器已经同意接收，并且全部交出去了
          const body = Readable.from([composed]);
          body.once("end", () => {
            submitted = true;
          });
          smtp.send({ from, to: [to] }, body, (sendError) => finish(sendError));
        });
      });
    };

    socket.once("error", finish);
    socket.once("connect", () => {
      clearTimeout(connectTimer);
      socket.off("error", finish);
      if (!settled) {
        talk();
      }
    });
  });
}

// ---- 失败的原因 ----

/** 去掉密码、验证码（不分大小写）和控制字符。先去掉再截断，免得截断处留下半截 */
function clean(text: string, secrets: string[]): string {
  const pattern = secrets.filter(Boolean).sort((left, right) => right.length - left.length).map((secret) => secret.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  return (pattern ? text.replace(new RegExp(pattern, "gi"), "***") : text).replace(/\p{C}+/gu, " ").replace(/\s+/g, " ").trim().slice(0, 200);
}

const refusedCodes = ["ECONNREFUSED", "EHOSTUNREACH", "ENETUNREACH", "EACCES", "EPERM"];

interface Attempt {
  to: string;
  secrets: string[];
  submitted: boolean;
  encrypted: boolean;
}

function explain(error: SmtpError, { encrypted, secrets, submitted, to }: Attempt): MailError {
  const said = error.response ? `。服务器的答复：${clean(error.response, secrets)}` : "";
  const fail = (kind: MailFailureKind, reason: string): MailError => new MailError(kind, reason + said);
  const status = error.responseCode ?? 0;
  const cause = `${error.code ?? ""} ${error.originalCode ?? ""} ${error.message}`;

  if (submitted && !status) {
    return new MailError("timeout", "邮件已经交给发信服务器，但没有等到它的确认，对方可能收到，也可能没有收到", true);
  }
  switch (error.code) {
    case "ENOTFOUND":
    case "EAI_AGAIN":
      return fail("dns", "找不到这个 SMTP 服务器，请检查地址是否写对");
    case "ENOAUTH":
      return fail("auth", encrypted ? "这个服务器不支持用账号密码登录，请检查服务器地址" : "服务器没有提供账号密码登录，多半是因为连接没有加密，请把加密方式改成 SSL/TLS 或 STARTTLS");
    case "EAUTH":
      return fail("auth", status >= 400 && status < 500 ? "登录暂时被拒绝，可能是登录太频繁，请过一会儿再试" : "账号或密码不对，登录被拒绝。QQ、163、Gmail 等要填授权码或应用专用密码，不是登录密码");
    case "ETIMEDOUT":
      return fail("timeout", error.timeoutType === "GREETING_TIMEOUT"
        ? `连上了服务器，但它没有回应。可能是加密方式与端口不对应（465、2465 一般用 SSL/TLS，587、2587 一般用 STARTTLS），也可能是${portBlockedHint}`
        : `连接超时。${portBlockedHint}`);
    case "EENVELOPE":
    case "EMESSAGE":
      return refusal(error, fail, status, to);
  }
  if (/CERT|SELF_SIGNED|UNABLE_TO_(GET|VERIFY)|certificate|altname/i.test(cause)) {
    return fail("certificate", `服务器的证书有问题（${certificateProblem(cause)}），为了不泄露密码，没有继续发信。请检查服务器地址是否写对`);
  }
  if (error.code === "ETLS" || /EPROTO|SSL|TLS|wrong version/i.test(cause)) {
    return fail("encryption", "没有建立起加密连接，请检查加密方式与端口是否对应：465、2465 一般用 SSL/TLS，587、2587 和阿里云的 80 一般用 STARTTLS");
  }
  if (refusedCodes.some((code) => cause.includes(code))) {
    return fail("connect", `连接被拒绝，请检查服务器和端口是否写对。${portBlockedHint}`);
  }
  return fail("connect", "连接中途断开了，请检查服务器、端口和加密方式是否对应");
}

function certificateProblem(cause: string): string {
  if (/EXPIRED/i.test(cause)) return "已经过期";
  if (/ALTNAME|altname/i.test(cause)) return "证书上的域名与服务器地址不符";
  return /SELF_SIGNED|self.signed/i.test(cause) ? "是自签名证书" : "不是受信任的机构签发的";
}

/** 登录成功之后被拒绝：发件地址、收件地址，还是邮件本身 */
function refusal(error: SmtpError, fail: (kind: MailFailureKind, reason: string) => MailError, status: number, to: string): MailError {
  // 下面按答复里的词判断，要先去掉收件地址：它由访客填写，里面可能正好有这些词
  const answer = clean(error.response ?? "", [to]);
  const isTemporary = status >= 400 && status < 500;
  // 收件域名不存在时，有的服务器给的也是 4xx
  if (error.command === "RCPT TO" && isTemporary && /4\.1\.\d|recipient|mailbox|domain/i.test(answer)) {
    return fail("recipient", "收件地址暂时收不了邮件，请检查邮箱是否写对");
  }
  if (isTemporary) {
    return fail("refused", "服务器暂时不接收，可能是发得太频繁或额度用完了，请过一会儿再试");
  }
  if (error.command === "MAIL FROM") {
    return fail("sender", "发件地址被拒绝。发件邮箱通常要与账号相同，或者属于在服务商那里验证过的域名");
  }
  if (error.command === "RCPT TO") {
    // 有的服务器到这一步才检查发件人，这时与收件人无关
    return /sender|relay|authenticat|not owned|mail from/i.test(answer)
      ? fail("sender", "服务器不允许用这个账号或发件地址发信。发件邮箱通常要与账号相同，或者属于在服务商那里验证过的域名")
      : fail("recipient", "收件地址被拒绝，请检查邮箱是否写对");
  }
  return fail("refused", "服务器拒收了这封邮件，可能被当成了垃圾邮件，或者发信额度用完了");
}
