// 充值接口的请求校验。金额用“元”字符串提交，在这里换算成整数分。
import { z } from "zod";
import { epaySignTypes } from "./epay";
import { parseYuan } from "./money";
import { titlePlaceholders } from "./recharge-settings";
import { adminOrderStatuses, rechargeEventCategories, rechargeReviewResults } from "./recharge-types";

const yuanSchema = z
  .string({ invalid_type_error: "金额必须是字符串，例如 \"10.00\"" })
  .trim()
  .transform((value, context) => {
    const fen = parseYuan(value);
    if (fen === null || fen === 0) {
      context.addIssue({ code: z.ZodIssueCode.custom, message: "金额需要大于 0，最多两位小数，不超过 100000 元" });
      return z.NEVER;
    }
    return fen;
  });

const methodSchema = z
  .object({
    type: z.string().trim().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,29}$/, "支付方式代码只能使用字母、数字、点、下划线和短横线，最多 30 位，例如 alipay"),
    label: z.string().trim().min(1, "请填写支付方式的显示名").max(20, "支付方式的显示名最多 20 个字"),
    enabled: z.boolean(),
  })
  .strict();

/** 没有提交的字段保持不变 */
export const updateRechargeSettingsSchema = z
  .object({
    /** 开启充值，或修改网关地址、商户号、密钥时必填 */
    currentPassword: z.string().max(200, "登录密码不正确").optional(),
    enabled: z.boolean().optional(),
    gatewayUrl: z.string().trim().max(300, "网关地址过长").optional(),
    merchantId: z.string().trim().regex(/^[A-Za-z0-9_-]{0,64}$/, "商户号只能包含字母、数字、下划线和短横线").optional(),
    /** 留空表示不修改 */
    merchantKey: z
      .string()
      .trim()
      .regex(/^(|[\x21-\x7e]{8,256})$/, "商户密钥需要 8 到 256 个字符，不能包含空格或中文")
      .nullish(),
    signType: z.enum(epaySignTypes).optional(),
    methods: z
      .array(methodSchema)
      .min(1, "至少保留一种支付方式")
      .max(10, "支付方式最多 10 种")
      .refine((methods) => new Set(methods.map((method) => method.type)).size === methods.length, "支付方式代码不能重复")
      .optional(),
    presets: z
      .array(yuanSchema)
      .max(12, "预设金额最多 12 个")
      .transform((amounts) => [...new Set(amounts)].sort((left, right) => left - right))
      .optional(),
    minAmount: yuanSchema.optional(),
    maxAmount: yuanSchema.optional(),
    titleTemplate: z
      .string()
      .trim()
      .min(1, "请填写订单标题")
      .max(60, "订单标题最多 60 个字")
      .refine(
        (value) => [...value.matchAll(/\{(\w*)\}/g)].every(([, name]) => titlePlaceholders.some((item) => item === name)),
        `订单标题只能使用这些占位符：${titlePlaceholders.map((name) => `{${name}}`).join("、")}`,
      )
      .optional(),
  })
  .strict();

export type UpdateRechargeSettingsInput = z.output<typeof updateRechargeSettingsSchema>;

/** 金额格式和范围由下单函数检查，以便返回统一的错误代码 */
export const createRechargeOrderSchema = z
  .object({
    amount: z.string({ required_error: "请选择充值金额", invalid_type_error: "金额必须是字符串，例如 \"10.00\"" }).trim().max(20, "金额格式不正确"),
    payType: z.string({ required_error: "请选择支付方式" }).trim().max(30, "支付方式不正确"),
  })
  .strict();

const optionalText = z.string().trim().max(200).optional().transform((value) => value || null);
/** datetime 只看形状，+99:99 这样的时区要再解析一次才能发现 */
const optionalTime = z
  .string()
  .refine(
    (value) => value === "" || (z.string().datetime({ offset: true }).safeParse(value).success && !Number.isNaN(Date.parse(value))),
    "时间需要是 ISO 格式，例如 2026-12-24T00:00:00Z",
  )
  .optional()
  .transform((value) => (value ? new Date(value).toISOString() : null));

const paging = {
  page: z.coerce.number().int().min(1).max(100_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
};

export const pageSchema = z.object(paging);

export const listEventsSchema = z.object({
  ...paging,
  category: z.union([z.literal(""), z.enum(rechargeEventCategories)]).optional().transform((value) => value || null),
  status: z.enum(["", "open", "resolved"]).optional().transform((value) => value || null),
});

export const resolveEventSchema = z.object({ note: z.string().trim().max(200, "备注最多 200 个字").default("") }).strict();

/** scope=account 只列出涉及开启状态、网关、商户号或密钥的修改 */
export const listChangesSchema = z
  .object({ ...paging, scope: z.enum(["", "account"]).optional() })
  .transform(({ scope, ...rest }) => ({ ...rest, onlySensitive: scope === "account" }));

export const confirmOrderSchema = z
  .object({
    /** 不允许其他符号：否则多打一个标点就成了“另一个编号”，查重会失效 */
    tradeNo: z
      .string({ required_error: "请填写支付平台的系统订单号（交易号）" })
      .trim()
      .regex(/^[A-Za-z0-9_-]{1,64}$/, "交易号只能包含字母、数字、下划线和短横线，最多 64 位。请填写支付平台的系统订单号，不是支付宝或微信账单里的编号"),
    merchantOrderNo: z
      .string({ required_error: "请填写支付平台那条付款记录上的商户订单号" })
      .trim()
      .min(1, "请填写支付平台那条付款记录上的商户订单号")
      .max(64, "商户订单号不正确"),
    note: z.string().trim().max(200, "备注最多 200 个字").default(""),
    /** 平台无法自动确认时，管理员声明已在平台后台核实；必须同时提供登录密码 */
    verifiedOnPlatform: z.boolean().default(false),
    currentPassword: z.string().max(200, "登录密码不正确").optional(),
  })
  .strict();

export type ConfirmOrderInput = z.output<typeof confirmOrderSchema>;

export const voidOrderSchema = z
  .object({ reason: z.string({ required_error: "请填写作废原因" }).trim().min(1, "请填写作废原因").max(200, "作废原因最多 200 个字") })
  .strict();

export const reviewOrderSchema = z
  .object({
    result: z.enum(rechargeReviewResults, { required_error: "请选择核实结果", invalid_type_error: "请选择核实结果" }),
    note: z.string().trim().max(200, "备注最多 200 个字").default(""),
  })
  .strict();

export type ReviewOrderInput = z.output<typeof reviewOrderSchema>;

export const listAdminOrdersSchema = z
  .object({
    ...paging,
    status: z.union([z.literal(""), z.enum(adminOrderStatuses)]).optional().transform((value) => value || null),
    userId: optionalText,
    q: optionalText,
    from: optionalTime,
    to: optionalTime,
    /** previous 只列出更换收款账户之前的订单 */
    account: z.enum(["", "previous"]).optional().transform((value) => value || null),
  })
  .transform(({ q, ...rest }) => ({ ...rest, query: q }));
