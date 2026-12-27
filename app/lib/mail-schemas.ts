// 发信设置和注册验证码接口的请求校验。
import { z } from "zod";
import { normalizeMailHost } from "./mail-settings";
import { mailEncryptions, mailLimits } from "./mail-types";
import { emailSchema } from "./validation";

/** 会进入 SMTP 命令或邮件头的内容都不能有换行等控制字符 */
const plainText = (name: string, max: number) =>
  z.string({ invalid_type_error: `${name}必须是文字` }).trim().max(max, `${name}最多 ${max} 个字符`).refine((value) => !/\p{C}/u.test(value), `${name}不能包含换行或其他控制字符`);

const wholeNumber = (name: string, max: number) =>
  z.number({ required_error: `请填写${name}`, invalid_type_error: `${name}必须是数字` }).int(`${name}必须是整数`).min(1, `${name}至少是 1`).max(max, `${name}不能超过 ${max}`);

const domain = z
  .string()
  .trim()
  .transform((value) => value.replace(/^@/, "").toLowerCase())
  .refine((value) => value.length <= 253 && /^([a-z0-9]([a-z0-9-]*[a-z0-9])?\.)+[a-z]([a-z0-9-]*[a-z0-9])$/.test(value), "邮箱域名格式不正确，例如 qq.com");

/** 没有提交的字段保持不变 */
export const updateMailSettingsSchema = z
  .object({
    /** 修改发信账号，或打开“注册需要邮箱验证码”时必填 */
    currentPassword: z.string().max(200, "登录密码不正确").optional(),
    host: z
      .string()
      .trim()
      .refine((value) => value === "" || normalizeMailHost(value) !== null, "SMTP 服务器只写域名或 IP，不带 http:// 和端口，例如 smtp.example.com")
      .transform((value) => normalizeMailHost(value) ?? "")
      .optional(),
    port: wholeNumber("端口", 65_535).optional(),
    encryption: z.enum(mailEncryptions, { errorMap: () => ({ message: "请选择加密方式" }) }).optional(),
    username: plainText("账号", 200).optional(),
    /** 留空表示不修改 */
    password: plainText("密码或授权码", 500).nullish(),
    fromEmail: z.string().trim().toLowerCase().refine((value) => value === "" || emailSchema().safeParse(value).success, "发件邮箱格式不正确").optional(),
    fromName: plainText("发件人名称", 60).optional(),
    codeRequired: z.boolean().optional(),
    allowedDomains: z.array(domain).max(mailLimits.domains, `最多填写 ${mailLimits.domains} 个域名`).transform((domains) => [...new Set(domains)]).optional(),
    dailyLimit: wholeNumber("每天最多发多少封", mailLimits.dailyLimit).optional(),
    /** 验证码开着时改发信账号，保存之前会先发一封测试邮件，这里是收件地址；不写就发给管理员自己 */
    testTo: emailSchema("测试邮件的收件地址格式不正确").optional(),
  })
  .strict();
export type UpdateMailSettingsInput = z.output<typeof updateMailSettingsSchema>;

export const sendTestMailSchema = z.object({ to: emailSchema("收件地址格式不正确") }).strict();

export const requestEmailCodeSchema = z.object({ email: emailSchema() }).strict();
