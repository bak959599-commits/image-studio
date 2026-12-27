// 本地模拟的发信服务器（SMTP），用于联调和测试。收到的邮件只留在内存里，不会真的发出去。
//
//   node scripts/mock-smtp-server.mjs [SMTP 端口，默认 2525] [HTTP 端口，默认 4030]
//
// 后台「站点设置 → 邮件与验证码」：服务器填 127.0.0.1，端口 2525，加密方式选“不加密”，账号和密码见下方默认值，可用环境变量修改：
//   MOCK_SMTP_USER、MOCK_SMTP_PASS、MOCK_HOST（默认 127.0.0.1）
//   MOCK_SMTP_TLS=starttls 或 ssl   要求加密，证书是启动时生成的自签名证书。网站会因此拒绝发信，除非启动网站时信任它：
//   MOCK_SMTP_CERT_FILE=路径        把证书写到这个文件，再用 NODE_EXTRA_CA_CERTS=同一路径 启动网站；此时服务器填 localhost
//
// 通过 HTTP 端口读取和控制：
//   GET    /__latest?to=邮箱   最近收到的一封（可以不写 to），code 是正文里的 6 位验证码；没有时返回 404
//   GET    /__messages         收到的全部邮件；DELETE 清空
//   POST   /__control {"mode":"..."}   模拟故障，{"mode":"ok"} 恢复正常。加上 "echo":true 时，拒绝的答复里会带上密码和邮件标题；
//                              "reply":"550 ..." 换成别的拒绝答复，用来照搬真实服务商的说法
//     auth 登录失败；sender 拒绝发件地址；recipient 拒绝收件地址；content 收完邮件后拒收；busy 暂时不接收；
//     silent 连上之后没有任何回应；hang 收下邮件但不答复；drop 一连上就断开
//   GET    /__info             端口、加密方式和证书
//
// 本文件会被单独挂载到容器里，不能引用其他文件。
import { generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer as createHttpServer } from "node:http";
import { createServer, isIP } from "node:net";
import { createServer as createTlsServer, TLSSocket } from "node:tls";
import { pathToFileURL } from "node:url";

export const defaultUser = "sender@mock.test";
export const defaultPass = "mock-smtp-pass-0123456789";

// ---- 自签名证书 ----

function der(tag, ...parts) {
  const body = Buffer.concat(parts.map((part) => Buffer.from(part)));
  const length = body.length < 128 ? [body.length] : body.length < 256 ? [0x81, body.length] : [0x82, body.length >> 8, body.length & 255];
  return Buffer.concat([Buffer.from([tag, ...length]), body]);
}

const pem = (label, data) => `-----BEGIN ${label}-----\n${data.toString("base64").match(/.{1,64}/g).join("\n")}\n-----END ${label}-----\n`;

/** 只用于测试。names 是域名或 IPv4，validDays 为负数时得到一张已经过期的证书 */
export function createCertificate({ names = ["localhost", "127.0.0.1"], validDays = 3 } = {}) {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const algorithm = der(0x30, Buffer.from("06082a8648ce3d040302", "hex")); // ecdsa-with-SHA256
  const name = der(0x30, der(0x31, der(0x30, Buffer.from("0603550403", "hex"), der(0x0c, `Mock SMTP ${randomBytes(4).toString("hex")}`)))); // 名字各不相同，同时信任几张时才不会认错
  const time = (days) => der(0x17, `${new Date(Date.now() + days * 86_400_000).toISOString().slice(2, 19).replace(/\D/g, "")}Z`);
  const alternatives = der(0x30, ...names.map((item) => (isIP(item) === 4 ? der(0x87, item.split(".").map(Number)) : der(0x82, item))));
  const extensions = der(0xa3, der(0x30, der(0x30, Buffer.from("0603551d11", "hex"), der(0x04, alternatives))));
  const content = der(
    0x30, der(0xa0, der(0x02, [2])), der(0x02, [1, ...randomBytes(8)]), algorithm, name, der(0x30, time(Math.min(-1, validDays - 1)), time(validDays)), name,
    publicKey.export({ type: "spki", format: "der" }), extensions,
  );
  const certificate = der(0x30, content, algorithm, der(0x03, [0], sign("sha256", content, privateKey)));
  return { cert: pem("CERTIFICATE", certificate), key: privateKey.export({ type: "pkcs8", format: "pem" }) };
}

// ---- 解析邮件 ----

const fromQuotedPrintable = (text) => Buffer.from(text.replace(/=\r?\n/g, "").replace(/=([0-9A-F]{2})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))), "latin1");
const decodeWords = (text) =>
  text.replace(/\?=\s+=\?/g, "?==?").replace(/=\?utf-8\?([bq])\?([^?]*)\?=/gi, (_, kind, data) => (kind.toLowerCase() === "b" ? Buffer.from(data, "base64") : fromQuotedPrintable(data.replaceAll("_", " "))).toString("utf8"));

function readPart(raw) {
  const cut = raw.indexOf("\r\n\r\n");
  const headers = raw.slice(0, cut).replace(/\r\n[ \t]+/g, " ").split("\r\n").map((line) => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim()]);
  const header = (name) => headers.find(([key]) => key.toLowerCase() === name)?.[1] ?? "";
  return { headers, header, body: raw.slice(cut + 4) };
}

/** 按 latin1 存下来的一封邮件，解出标题、纯文本和 HTML。只认得本站会发出的格式 */
export function parseMessage(raw) {
  const { body, header, headers } = readPart(raw);
  const boundary = /boundary="?([^";]+)"?/i.exec(header("content-type"))?.[1];
  const parts = boundary ? body.split(`--${boundary}`).slice(1, -1).map((part) => readPart(part.replace(/^\r\n/, ""))) : [readPart(raw)];
  const content = (type) => {
    const part = parts.find((item) => item.header("content-type").toLowerCase().startsWith(type));
    if (!part) return "";
    const encoding = part.header("content-transfer-encoding").toLowerCase();
    const bytes = encoding === "base64" ? Buffer.from(part.body, "base64") : encoding === "quoted-printable" ? fromQuotedPrintable(part.body) : Buffer.from(part.body, "latin1");
    return bytes.toString("utf8").trim();
  };
  const text = content("text/plain");
  return { subject: decodeWords(header("subject")), from: decodeWords(header("from")), text, html: content("text/html"), code: /(?<!\d)\d{6}(?!\d)/.exec(text)?.[0] ?? null, headers };
}

// ---- 服务器 ----

export function createMockSmtp({ user = defaultUser, pass = defaultPass, tls = "off", certificate = tls === "off" ? null : createCertificate(), authNeedsTls = false } = {}) {
  const messages = [];
  /** 每次连接用过的命令，不含账号密码 */
  const sessions = [];
  let control = { mode: "ok" };

  function serve(socket, encrypted) {
    const commands = [];
    sessions.push(commands);
    let buffer = "";
    let envelope = { from: null, to: [] };
    let isData = false;
    let onLine = null; // AUTH LOGIN 时等待账号和密码
    let isLoggedIn = false;
    const active = { socket, encrypted };
    const say = (text) => active.socket.write(`${text}\r\n`);
    const refuse = (text, extra = "") => say(`${control.reply ?? text}${control.echo ? ` ${extra}` : ""}`);
    const mode = () => control.mode ?? "ok";

    function login(name, password) {
      if (mode() === "auth" || name !== user || password !== pass) return refuse("535 5.7.8 Error: authentication failed", `password=${password} plain=${Buffer.from(`\0${name}\0${password}`).toString("base64")}`);
      isLoggedIn = true;
      return say("235 2.7.0 Authentication successful");
    }

    function received(raw) {
      const { from, to } = envelope;
      envelope = { from: null, to: [] };
      const message = parseMessage(raw);
      if (mode() === "content") return refuse("554 5.7.1 Message rejected as spam:", message.subject);
      messages.push({ at: new Date().toISOString(), envelope: { from, to }, encrypted: active.encrypted, ...message, raw: Buffer.from(raw, "latin1").toString("utf8") });
      return mode() === "hang" ? undefined : say("250 2.0.0 Ok: queued");
    }

    function command(line) {
      if (onLine) {
        const next = onLine;
        onLine = null;
        return next(line);
      }
      const [verb, ...rest] = line.split(" ");
      const name = verb.toUpperCase();
      commands.push(name === "AUTH" ? `AUTH ${rest[0]}` : line);
      switch (name) {
        case "EHLO":
        case "HELO":
          return say(["250-mock.test", ...(tls === "starttls" && !active.encrypted ? ["250-STARTTLS"] : []), ...(authNeedsTls && !active.encrypted ? [] : ["250-AUTH LOGIN PLAIN"]), "250 8BITMIME"].join("\r\n"));
        case "STARTTLS": {
          if (tls !== "starttls" || active.encrypted) return say("502 5.5.1 STARTTLS is not supported");
          say("220 2.0.0 Ready to start TLS");
          socket.removeAllListeners("data");
          const secured = new TLSSocket(socket, { isServer: true, ...certificate });
          active.socket = secured;
          active.encrypted = true;
          listen(secured);
          return undefined;
        }
        case "AUTH": {
          const fromBase64 = (text) => Buffer.from(text, "base64").toString("utf8");
          if (rest[0]?.toUpperCase() === "PLAIN") {
            const [, account, password] = fromBase64(rest[1] ?? "").split("\0");
            return login(account, password);
          }
          onLine = (account) => {
            onLine = (password) => login(fromBase64(account), fromBase64(password));
            say("334 UGFzc3dvcmQ6");
          };
          return say("334 VXNlcm5hbWU6");
        }
        case "MAIL":
          if (!isLoggedIn) return say("530 5.7.0 Authentication required");
          if (mode() === "busy") return refuse("451 4.7.1 Too many messages, try again later");
          if (mode() === "sender") return refuse("553 5.7.1 Sender address rejected: not owned by user");
          envelope.from = /<([^>]*)>/.exec(line)?.[1] ?? "";
          return say("250 2.1.0 Ok");
        case "RCPT": {
          if (envelope.from === null) return say("503 5.5.1 Error: need MAIL command");
          const to = /<([^>]*)>/.exec(line)?.[1] ?? "";
          if (mode() === "recipient") return refuse(`550 5.1.1 <${to}>: Recipient address rejected: User unknown`);
          envelope.to.push(to);
          return say("250 2.1.5 Ok");
        }
        case "DATA":
          if (envelope.to.length === 0) return say("503 5.5.1 Error: need RCPT command");
          isData = true;
          return say("354 End data with <CR><LF>.<CR><LF>");
        case "RSET":
          envelope = { from: null, to: [] };
          return say("250 2.0.0 Ok");
        case "NOOP":
          return say("250 2.0.0 Ok");
        case "QUIT":
          say("221 2.0.0 Bye");
          return active.socket.end();
        default:
          return say("502 5.5.2 Error: command not recognized");
      }
    }

    function listen(stream) {
      stream.on("error", () => undefined);
      stream.on("data", (chunk) => {
        buffer += chunk.toString("latin1");
        while (true) {
          const end = buffer.indexOf(isData ? "\r\n.\r\n" : "\r\n");
          if (end < 0) return;
          const text = buffer.slice(0, end);
          buffer = buffer.slice(end + (isData ? 5 : 2));
          if (isData) {
            isData = false;
            received(text.replace(/^\.\./gm, "."));
          } else {
            command(text);
          }
        }
      });
    }

    if (mode() === "drop") return socket.destroy();
    listen(socket);
    if (mode() !== "silent") say("220 mock.test ESMTP");
    return undefined;
  }

  const server = tls === "ssl" ? createTlsServer(certificate, (socket) => serve(socket, true)) : createServer((socket) => serve(socket, false));
  server.on("tlsClientError", () => undefined);

  const http = createHttpServer(async (request, response) => {
    const url = new URL(request.url, "http://mock.local");
    const json = (payload, status = 200) => {
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(payload, null, 2));
    };
    const chunks = [];
    for await (const chunk of request) chunks.push(chunk);
    try {
      if (url.pathname === "/__control") {
        control = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
        return json({ ok: true });
      }
      if (url.pathname === "/__messages") {
        if (request.method === "DELETE") messages.length = 0;
        return json(messages);
      }
      if (url.pathname === "/__latest") {
        const to = url.searchParams.get("to")?.toLowerCase();
        const latest = messages.findLast((message) => !to || message.envelope.to.includes(to));
        return latest ? json(latest) : json({ error: "no message" }, 404);
      }
      if (url.pathname === "/__info") return json({ port: server.address()?.port ?? null, tls, user, cert: certificate?.cert ?? null });
      return json({ error: "not found" }, 404);
    } catch (error) {
      return json({ error: error instanceof Error ? error.message : "mock failed" }, 500);
    }
  });

  return { server, http, messages, sessions, certificate, setControl: (next) => { control = next; } };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [smtpPort, httpPort] = [Number(process.argv[2] ?? 2525), Number(process.argv[3] ?? 4030)];
  const host = process.env.MOCK_HOST ?? "127.0.0.1";
  const tls = process.env.MOCK_SMTP_TLS || "off";
  if (!["off", "starttls", "ssl"].includes(tls)) {
    console.error("MOCK_SMTP_TLS 只能是 starttls 或 ssl");
    process.exit(2);
  }
  const mock = createMockSmtp({ user: process.env.MOCK_SMTP_USER || defaultUser, pass: process.env.MOCK_SMTP_PASS || defaultPass, tls });
  if (mock.certificate && process.env.MOCK_SMTP_CERT_FILE) writeFileSync(process.env.MOCK_SMTP_CERT_FILE, mock.certificate.cert);
  mock.server.listen(smtpPort, host, () => console.log(`mock smtp server: ${host}:${smtpPort} (tls: ${tls})`));
  mock.http.listen(httpPort, host, () => console.log(`received mail: http://${host}:${httpPort}/__messages`));
}
