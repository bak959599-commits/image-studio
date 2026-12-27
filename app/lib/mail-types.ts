// 发信设置和注册验证码的类型、预设，前后端共用，不能引用 node 的模块。

/** ssl：一连上就加密；starttls：连上之后必须切换成加密；auto：按端口判断，能加密就加密；none：明文 */
export const mailEncryptions = ["ssl", "starttls", "auto", "none"] as const;
export type MailEncryption = (typeof mailEncryptions)[number];

export interface MailPreset {
  key: string;
  label: string;
  host: string;
  port: number;
  encryption: MailEncryption;
  /** 账号和密码该填什么，直接显示给管理员 */
  hint: string;
}

/** 端口和加密方式逐个连上去看过服务器的答复，见 docs/ARCHITECTURE.md 的“发信” */
export const mailPresets: readonly MailPreset[] = [
  { key: "resend", label: "Resend（2465 端口）", host: "smtp.resend.com", port: 2465, encryption: "ssl", hint: "账号固定填 resend，密码填 Resend 的 API Key。发件邮箱要属于在 Resend 验证过的域名。" },
  { key: "aliyun-80", label: "阿里云邮件推送（80 端口）", host: "smtpdm.aliyun.com", port: 80, encryption: "starttls", hint: "账号填控制台里的发信地址，密码填为它设置的 SMTP 密码，发件邮箱与账号相同。这是华东 1（杭州）的服务器，其他地域请改成控制台给出的地址。" },
  { key: "aliyun-465", label: "阿里云邮件推送（465 端口）", host: "smtpdm.aliyun.com", port: 465, encryption: "ssl", hint: "账号填控制台里的发信地址，密码填为它设置的 SMTP 密码，发件邮箱与账号相同。连不上时换成 80 端口。" },
  { key: "qq", label: "QQ 邮箱", host: "smtp.qq.com", port: 465, encryption: "ssl", hint: "先在 QQ 邮箱的设置里开启 SMTP 服务，密码填那里生成的授权码，不是 QQ 密码。发件邮箱与账号相同。" },
  { key: "163", label: "163 邮箱", host: "smtp.163.com", port: 465, encryption: "ssl", hint: "先在 163 邮箱的设置里开启 SMTP 服务，密码填那里生成的授权码，不是登录密码。发件邮箱与账号相同。" },
  { key: "gmail", label: "Gmail", host: "smtp.gmail.com", port: 465, encryption: "ssl", hint: "谷歌账号要先开启两步验证，密码填“应用专用密码”，不是登录密码。发件邮箱与账号相同。" },
  { key: "outlook", label: "Outlook", host: "smtp-mail.outlook.com", port: 587, encryption: "starttls", hint: "微软正在停止用密码发信，个人邮箱多半会提示登录失败，建议换用别的服务商。" },
];

export const portBlockedHint = "服务器商可能封了 25/465/587 端口，可以换用支持其他端口的发信服务，例如 Resend 的 2465 端口或阿里云邮件推送的 80 端口";

/** 改了其中任何一项，之前的测试就不算数了。加密方式也算：选错同样发不出去 */
export const mailAccountFields = ["host", "port", "encryption", "username", "password", "fromEmail"] as const;

export const mailLimits = { dailyLimit: 100_000, domains: 50 };

/** 验证码的规则，界面上的说明和倒计时也用它 */
export const emailCodeRules = { digits: 6, minutes: 10, resendSeconds: 60, perHour: 5, maxAttempts: 5 };

export interface AdminMailSettings {
  host: string;
  port: number;
  encryption: MailEncryption;
  username: string;
  /** 密码只写不读 */
  passwordConfigured: boolean;
  fromEmail: string;
  /** 为空时用站点名称 */
  fromName: string;
  /** 注册需要邮箱验证码 */
  codeRequired: boolean;
  /** 只允许这些域名注册，为空表示不限制 */
  allowedDomains: string[];
  dailyLimit: number;
  /** 还没有填写的发信设置 */
  missing: string[];
  /** 现在保存的这套设置最近一次测试成功；改过设置之后、重新测试之前为 null */
  tested: { at: string; encrypted: boolean } | null;
  /** 最近发信失败了，之后还没有成功过。只是某一个收件地址有问题的不算 */
  broken: boolean;
  /** 过去 24 小时发了多少封验证码邮件 */
  sentLast24h: number;
  lastSuccessAt: string | null;
  lastFailure: { at: string; reason: string } | null;
  /** 开着验证码却发不出去的原因，没有问题时为 null */
  alert: string | null;
}

/** 发一封测试邮件的结果。没有发出去也是正常的答复，原因写在 reason 里 */
export type MailTestResult = { sent: true; to: string; encrypted: boolean } | { sent: false; to: string; reason: string };
