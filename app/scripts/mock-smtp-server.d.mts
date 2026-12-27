import type { Server as HttpServer } from "node:http";
import type { Server } from "node:net";

export interface MockMail {
  at: string;
  envelope: { from: string; to: string[] };
  encrypted: boolean;
  /** 解码之后的邮件头 */
  subject: string;
  from: string;
  text: string;
  html: string;
  /** 正文里的 6 位数字 */
  code: string | null;
  /** 没有解码的全部邮件头 */
  headers: Array<[name: string, value: string]>;
  raw: string;
}

export interface MockSmtpControl {
  mode?: "ok" | "auth" | "sender" | "recipient" | "content" | "busy" | "silent" | "hang" | "drop";
  /** 拒绝的答复里带上密码和邮件标题，用来检查它们不会出现在日志里 */
  echo?: boolean;
  /** 换成别的拒绝答复 */
  reply?: string;
}

export const defaultUser: string;
export const defaultPass: string;
export function createCertificate(options?: { names?: string[]; validDays?: number }): { cert: string; key: string };
export function parseMessage(raw: string): Pick<MockMail, "subject" | "from" | "text" | "html" | "code" | "headers">;
export function createMockSmtp(options?: {
  user?: string;
  pass?: string;
  tls?: "off" | "starttls" | "ssl";
  certificate?: { cert: string; key: string } | null;
  /** 没有加密时不提供登录 */
  authNeedsTls?: boolean;
}): {
  server: Server;
  http: HttpServer;
  messages: MockMail[];
  /** 每次连接收到的命令，不含账号密码 */
  sessions: string[][];
  certificate: { cert: string; key: string } | null;
  setControl(control: MockSmtpControl): void;
};
