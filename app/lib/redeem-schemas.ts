// 卡密兑换接口的请求校验。
import { isIP } from "node:net";
import { z } from "zod";
import { redeemHardLimits } from "./redeem-settings";
import { redeemCodeStatuses, redeemConfirmKinds, redeemLogActions, redeemSources } from "./redeem-types";

const password = z.string().max(200, "登录密码不正确").optional();
const wholeNumber = (name: string, max: number) =>
  z
    .number({ required_error: `请填写${name}`, invalid_type_error: `${name}必须是数字` })
    .int(`${name}必须是整数`)
    .min(1, `${name}至少是 1`)
    .max(max, `${name}不能超过 ${max}`);
const note = z.string().trim().max(200, "备注最多 200 个字").default("");
/** 带时区的 ISO 时间；空字符串和 null 表示没有 */
const isoTime = (name: string) =>
  z
    .string()
    .refine((value) => value === "" || (z.string().datetime({ offset: true }).safeParse(value).success && !Number.isNaN(Date.parse(value))), `${name}需要是 ISO 格式，例如 2027-01-31T16:00:00Z`)
    .nullish()
    .transform((value) => (value ? new Date(value).toISOString() : null));
const expiresAt = isoTime("有效期");

export const redeemSchema = z.object({ code: z.string({ required_error: "请填写卡密", invalid_type_error: "请填写卡密" }).trim().min(1, "请填写卡密").max(300, "卡密格式不正确，请只粘贴卡密本身") }).strict();

/** 没有提交的字段保持不变 */
export const updateRedeemSettingsSchema = z
  .object({
    /** 填写或更换购买链接、说明时必填 */
    currentPassword: password,
    enabled: z.boolean().optional(),
    purchaseUrl: z.string().trim().max(500, "购买链接最多 500 个字符").optional(),
    description: z.string().trim().max(500, "说明最多 500 个字").optional(),
    maxQuantity: wholeNumber("单次张数上限", redeemHardLimits.quantity).optional(),
    maxCreditsPerCode: wholeNumber("单张积分上限", redeemHardLimits.creditsPerCode).optional(),
  })
  .strict();
export type UpdateRedeemSettingsInput = z.output<typeof updateRedeemSettingsSchema>;

const uses = wholeNumber("可兑换次数", redeemHardLimits.uses).default(1);
const credits = wholeNumber("积分", redeemHardLimits.creditsPerCode);
const quantity = wholeNumber("数量", redeemHardLimits.quantity);

export const generateCodesSchema = z
  .object({
    credits,
    quantity,
    maxUses: uses,
    expiresAt,
    note,
    prefix: z.string().trim().regex(/^[A-Za-z0-9]{0,10}$/, "前缀只能是字母和数字，最多 10 位").default("").transform((value) => value.toUpperCase()),
  })
  .strict();
export type GenerateCodesInput = z.output<typeof generateCodesSchema>;

export const addCodesSchema = z
  .object({
    text: z.string({ required_error: "请填写卡密，每行一张" }),
    /** 没有写积分的行用它 */
    credits: credits.optional(),
    maxUses: uses,
    expiresAt,
    note,
    /** 管理员看过提醒、确定没有问题的种类 */
    confirm: z.array(z.enum(redeemConfirmKinds)).max(10).default([]),
  })
  .strict();
export type AddCodesInput = z.output<typeof addCodesSchema>;

const paging = {
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
};
const text = z.string().trim().max(300).nullish().transform((value) => value || null);
const choice = <T extends [string, ...string[]]>(values: T) => z.union([z.literal(""), z.enum(values)]).nullish().transform((value) => (value || null) as T[number] | null);
const filters = {
  status: choice([...redeemCodeStatuses]),
  source: choice([...redeemSources]),
  batchId: text,
  userId: text,
  keyId: text,
  q: text,
  exported: z.enum(["", "yes", "no"]).nullish().transform((value) => (value ? value === "yes" : null)),
};

export const pageSchema = z.object(paging);
export const listCodesSchema = z.object({ ...paging, ...filters });
export type ListCodesInput = z.output<typeof listCodesSchema>;
export const listBatchesSchema = z.object({ ...paging, source: filters.source, keyId: text, requestId: text });
export const listLogsSchema = z.object({ ...paging, action: choice([...redeemLogActions]) });
export const listCallsSchema = z.object({ ...paging, keyId: text, refused: z.enum(["", "yes"]).nullish().transform((value) => value === "yes") });

const ids = z.array(z.string().max(40)).min(1, "请选择卡密").max(500, "一次最多选择 500 张，更多时请按批次操作");

const id = z.string().trim().min(1).max(40).optional();
export const changeCodesSchema = z
  .object({
    action: z.enum(["disable", "enable", "void", "delete"]),
    ids: ids.optional(),
    batchId: id,
    /** 这个接口密钥生成的全部卡密；since 只算这个时间之后生成的 */
    keyId: id,
    since: isoTime("since "),
    reason: z.string().trim().max(200, "原因最多 200 个字").default(""),
  })
  .strict()
  .refine((input) => [input.ids, input.batchId, input.keyId].filter((value) => value !== undefined).length === 1, "请选择若干张卡密、一个批次或一个密钥，三选一")
  .refine((input) => input.since === null || input.keyId !== undefined, "since 只能与 keyId 一起用");
export type ChangeCodesInput = z.output<typeof changeCodesSchema>;

/**
 * 给出 ids 时只导出这些，不看其他条件。没有写 status 和 exported 时，只导出可用的、还没有交出去过的：
 * 接口已经发给买家的、已经上架过的混进去，同一张就会卖给两个人。要包括它们，必须明确传空字符串。
 */
export const exportCodesSchema = z
  .object({
    format: z.enum(["text", "csv"]),
    ids: ids.optional(),
    /** 重新下载以前的某一次导出，内容是那一次的操作记录编号 */
    exportId: id,
    ...filters,
    status: z.preprocess((value) => (value === undefined ? "active" : value), filters.status),
    exported: z.preprocess((value) => (value === undefined ? "no" : value), filters.exported),
  })
  .strict();
export type ExportCodesInput = z.output<typeof exportCodesSchema>;

// ---- 接口密钥 ----

/** 一个地址，或 192.0.2.0/24 这样的一段 */
const ipRange = z.string().trim().refine((value) => {
  const [address, bits, ...rest] = value.split("/");
  const family = isIP(address);
  return family !== 0 && rest.length === 0 && (bits === undefined || (/^\d{1,3}$/.test(bits) && Number(bits) <= (family === 4 ? 32 : 128)));
}, "来源 IP 格式不正确，例如 203.0.113.7 或 203.0.113.0/24");

const maxDaily = redeemHardLimits.creditsPerBatch;
const keyFields = {
  name: z.string({ required_error: "请填写名称" }).trim().min(1, "请填写名称").max(40, "名称最多 40 个字"),
  allowedIps: z.array(ipRange).max(20, "来源 IP 最多 20 个"),
  dailyCredits: wholeNumber("每日上限", maxDaily),
  maxCreditsPerCall: wholeNumber("单次上限", maxDaily),
};

export const createKeySchema = z.object({ ...keyFields, allowedIps: keyFields.allowedIps.default([]), currentPassword: password }).strict();
export type CreateKeyInput = z.output<typeof createKeySchema>;

export const updateKeySchema = z
  .object({ name: keyFields.name.optional(), allowedIps: keyFields.allowedIps.optional(), dailyCredits: keyFields.dailyCredits.optional(), maxCreditsPerCall: keyFields.maxCreditsPerCall.optional(), enabled: z.boolean().optional(), currentPassword: password })
  .strict();
export type UpdateKeyInput = z.output<typeof updateKeySchema>;

// ---- 开放接口 ----

/** 给脚本作者看的错误都用中文说明是哪一项；自己写了说明的（含有中文）照用 */
const explainIssue: z.ZodErrorMap = (issue, { defaultError }) => {
  if (/\p{Script=Han}/u.test(defaultError)) {
    return { message: defaultError };
  }
  const name = issue.path.join(".");
  if (issue.code === "unrecognized_keys") {
    return { message: `不认识的参数：${issue.keys.join("、")}` };
  }
  return { message: name ? `${name} 的格式不正确` : "请求体必须是一个 JSON 对象" };
};
export const parseOpen = <Schema extends z.ZodTypeAny>(schema: Schema, body: unknown): z.output<Schema> => schema.parse(body, { errorMap: explainIssue }) as z.output<Schema>;

export const issueCodesSchema = z
  .object({
    credits,
    quantity: quantity.default(1),
    /** 用天数而不用时间：超时重试时内容不变，才能认出是同一次 */
    validDays: wholeNumber("有效天数", 3_650).nullish().transform((value) => value ?? null),
    note,
    requestId: z.string().trim().regex(/^[A-Za-z0-9._:-]{1,64}$/, "requestId 只能有字母、数字和 . _ : -，最多 64 位").nullish().transform((value) => value ?? null),
  })
  .strict();
export type IssueCodesInput = z.output<typeof issueCodesSchema>;

export const lookupCodeSchema = z.object({ code: z.string({ required_error: "请提供 code" }).max(300) }).strict();
export const voidCodeSchema = lookupCodeSchema.extend({ reason: z.string().trim().max(200, "原因最多 200 个字").default("") }).strict();
