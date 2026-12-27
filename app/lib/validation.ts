import { z } from "zod";
import { sizeOptions } from "./image-options";
import { creditEntryTypes } from "./credit-ledger";
import { maxPromptLength } from "./generation-check";
import {
  isCustomResolution,
  isPlainObject,
  isResolutionTier,
  maxImagesPerRequestLimit,
  maxReferenceImagesLimit,
  parseSizeRatio,
  referenceImageFields,
  reservedRequestParams,
  resolutionTiers,
  sizeModes,
} from "./model-capabilities";
import { cleanLine, countChars } from "./notice-types";
import {
  generationModes,
  imageConcurrencyLimits,
  imageProviders,
  siteSettingLimits,
  taskStatuses,
  templateCategories,
  templateScopes,
  templateVariableTypes,
  userRoles,
  userStatuses,
} from "./types";

/** 单个任务可附加的参考图数量上限，与前端一致 */
const maxReferenceImagesPerTask = 4;

const nullableString = z
  .union([z.string(), z.null(), z.undefined()])
  .transform((value) => (value && value.trim() !== "" ? value.trim() : null));

const resolutionSchema = z
  .string()
  .trim()
  .nullish()
  .transform((value) => value || "auto")
  .refine((value) => value === "auto" || isResolutionTier(value) || isCustomResolution(value), "分辨率格式不正确");

/** null 表示不指定画质，由模型自动决定 */
const qualitySchema = nullableString.transform((value) => (value === "auto" ? null : value));

/** 页面上显示的价格；服务端价格更高时拒绝提交，避免用户被多扣 */
const expectedCreditsSchema = z.number().int().min(0).nullish().transform((value) => value ?? null);

const templateVariableOptionSchema = z.object({
  label: z.string({ message: "请填写选项的文字" }).trim().min(1, "请填写选项的文字").max(40, "选项的文字最多 40 个字"),
  value: z.string({ message: "请填写选项的内容" }).trim().min(1, "请填写选项的内容").max(120, "选项的内容最多 120 个字"),
});

export const templateVariableSchema = z.object({
  key: z.string({ message: "请填写变量的占位符 key" }).trim().min(1, "请填写变量的占位符 key").max(40, "占位符 key 最多 40 个字"),
  label: z.string({ message: "请填写变量的表单名称" }).trim().min(1, "请填写变量的表单名称").max(40, "表单名称最多 40 个字"),
  type: z.enum(templateVariableTypes, { message: "变量的输入类型不正确" }).default("text"),
  required: z.boolean({ message: "变量的“必填”只能是 true 或 false" }).default(false),
  placeholder: nullableString,
  defaultValue: nullableString,
  helperText: nullableString,
  options: z.array(templateVariableOptionSchema, { message: "变量的下拉选项格式不正确" }).max(12, "每个变量最多 12 个下拉选项").default([]),
});

/** 提交的页面属于谁，可以不带。单独解析：要先于其他参数核对，见 generation-tasks 和 source-images */
export const pageOwnerSchema = z.object({
  ownerId: z.string({ invalid_type_error: "ownerId 必须是字符串" }).min(1, "ownerId 不能为空").optional(),
});

export const createGenerationTaskSchema = z
  .object({
    mode: z.enum(generationModes),
    prompt: z.string().trim().min(1, "prompt 不能为空").max(maxPromptLength, "prompt 过长"),
    negativePrompt: nullableString,
    size: z.enum(sizeOptions).default("auto"),
    resolution: resolutionSchema,
    quality: qualitySchema,
    modelId: nullableString,
    expectedCredits: expectedCreditsSchema,
    quantity: z.union([z.literal(1), z.literal(2), z.literal(4)]).default(1),
    requestedConcurrency: z.union([z.literal(1), z.null()]).optional(),
    templateId: nullableString,
    sourceImageId: nullableString,
    sourceImageIds: z.array(z.string()).max(maxReferenceImagesPerTask, `参考图最多 ${maxReferenceImagesPerTask} 张`).optional(),
    conversationId: nullableString,
    applyFixedPrompt: z.boolean().optional().default(true),
    referenceStrength: z.coerce.number().min(0).max(1).default(0.6),
    styleStrength: z.coerce.number().min(0).max(1).default(0.7),
  })
  .superRefine((value, ctx) => {
    if (value.mode !== "text_to_image" && !value.sourceImageId && (!value.sourceImageIds || value.sourceImageIds.length === 0)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "图生图需要上传或选择参考图",
        path: ["sourceImageId"],
      });
    }
  });

export const listTasksQuerySchema = z.object({
  status: z
    .string()
    .optional()
    .transform((value) => {
      if (!value) {
        return [];
      }
      return value
        .split(",")
        .map((item) => item.trim())
        .filter((item): item is (typeof taskStatuses)[number] =>
          taskStatuses.includes(item as (typeof taskStatuses)[number]),
        );
    }),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

export const listImagesQuerySchema = z.object({
  mode: z
    .string()
    .optional()
    .transform((value) =>
      value === "edit_image"
        ? "image_to_image"
        : generationModes.includes(value as (typeof generationModes)[number])
        ? (value as (typeof generationModes)[number])
        : null,
    ),
  templateId: nullableString,
  keyword: nullableString,
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(60).default(30),
});

export const createTemplateSchema = z.object({
  scope: z.enum(templateScopes).default("user"),
  name: z.string().trim().min(1, "模板名称不能为空").max(80, "模板名称最多 80 个字"),
  category: z.enum(templateCategories).default("company"),
  description: nullableString,
  defaultPrompt: z.string().trim().min(1, "默认 prompt 不能为空").max(maxPromptLength, "默认 prompt 过长"),
  defaultNegativePrompt: nullableString,
  defaultSize: z.enum(sizeOptions).default("auto"),
  defaultReferenceStrength: z.coerce.number().min(0).max(1).default(0.6),
  defaultStyleStrength: z.coerce.number().min(0).max(1).default(0.7),
  sourceImageId: nullableString,
  templateVariables: z.array(templateVariableSchema, { message: "模板变量的格式不正确" }).max(12, "最多 12 个模板变量").default([]),
});

export const updateTemplateSchema = createTemplateSchema.partial().extend({
  name: z.string().trim().min(1, "模板名称不能为空").max(80, "模板名称最多 80 个字").optional(),
  defaultPrompt: z.string().trim().min(1, "默认 prompt 不能为空").max(maxPromptLength, "默认 prompt 过长").optional(),
});

export const listTemplatesQuerySchema = z.object({
  category: z
    .string()
    .optional()
    .transform((value) =>
      templateCategories.includes(value as (typeof templateCategories)[number])
        ? (value as (typeof templateCategories)[number])
        : null,
    ),
  scope: z
    .string()
    .optional()
    .transform((value) =>
      templateScopes.includes(value as (typeof templateScopes)[number])
        ? (value as (typeof templateScopes)[number])
        : "all",
    ),
});

export const deleteImagesSchema = z.object({
  imageIds: z.array(z.string().trim().min(1)).min(1).max(60),
});

export const createTemplateFromImageSchema = z.object({
  imageId: z.string().trim().min(1),
  name: z.string().trim().min(1, "模板名称不能为空").max(80, "模板名称最多 80 个字"),
  category: z.enum(templateCategories).default("company"),
  description: nullableString,
});

/** 站点名称等一行文字。会用在网页标题、邮件和订单里，去掉换行和控制字符 */
const siteText = (name: string, max: number) =>
  z
    .string({ invalid_type_error: `${name}必须是文字` })
    .transform(cleanLine)
    .refine((value) => value !== "", `请填写${name}`)
    .refine((value) => countChars(value) <= max, `${name}最多 ${max} 个字`);
const between = (name: string, { min, max }: { min: number; max: number }) =>
  z.coerce.number({ invalid_type_error: `${name}必须是数字` }).min(min, `${name}需要在 ${min} 到 ${max} 之间`).max(max, `${name}需要在 ${min} 到 ${max} 之间`);
const retentionDays = `图片自动删除天数需要是 0 到 ${siteSettingLimits.retentionDays} 的整数`;

export const updateAdminSettingsSchema = z.object({
  imageProvider: z.enum(imageProviders).optional(),
  sub2apiApiKey: z.string().trim().min(1).max(500).optional(),
  sub2apiBaseUrl: z.string().trim().url().max(300).optional(),
  imageProviderChannels: z
    .array(
      z.object({
        id: z.string().trim().max(80).optional(),
        name: z.string().trim().min(1, "渠道名称不能为空").max(60),
        enabled: z.boolean().default(true),
        priority: z.coerce.number().int().min(1).max(1000),
        // 具体校验在 saveImageProviderChannels，错误信息会带上渠道名称
        baseUrl: z.string().trim().max(300).default(""),
        model: z.string().trim().max(100).default(""),
        apiKey: z.string().trim().max(500).nullable().optional(),
      }),
    )
    .max(20)
    .optional(),
  openaiOAuthProxyUrl: z.union([z.string().trim().max(500), z.null()]).optional(),
  imageModel: z.string().trim().min(1).max(100).optional(),
  promptOptimizerModel: z.string().trim().min(1).max(100).optional(),
  promptOptimizerEnabled: z.boolean().optional(),
  imageConcurrency: z.coerce.number().int().min(imageConcurrencyLimits.min).max(imageConcurrencyLimits.max).optional(),
  imageRetentionDays: z.coerce.number({ invalid_type_error: retentionDays }).int(retentionDays).min(0, retentionDays).max(siteSettingLimits.retentionDays, retentionDays).optional(),
  siteTitle: siteText("站点标题", siteSettingLimits.title).optional(),
  siteSubtitle: siteText("站点副标题", siteSettingLimits.subtitle).optional(),
  creditUnit: siteText("积分名称", siteSettingLimits.creditUnit).optional(),
  creditShowYuan: z.boolean().optional(),
  usdCnyRate: between("美元兑人民币汇率", siteSettingLimits.usdCnyRate).optional(),
  priceMarkup: between("加价倍数", siteSettingLimits.priceMarkup).optional(),
  registrationEnabled: z.boolean().optional(),
  registrationDefaultGroupId: z.string().trim().min(1).optional(),
});

const modelCapabilitiesSchema = z
  .object({
    textToImage: z.boolean(),
    imageEdit: z.boolean(),
    maxReferenceImages: z.coerce.number().int().min(0).max(maxReferenceImagesLimit),
    referenceImageField: z.enum(referenceImageFields),
    sizeMode: z.enum(sizeModes),
    sizeParam: z.string().trim().max(40).regex(/^[A-Za-z_][A-Za-z0-9_]*$/, "尺寸字段名不正确"),
    sizes: z
      .array(z.string().trim().refine((value) => parseSizeRatio(value) !== null, "尺寸格式应为 1024x1024 或 16:9"))
      .max(40),
    pixels: z.object({
      targetPixels: z.coerce.number().int().min(65_536).max(67_108_864),
      minEdge: z.coerce.number().int().min(64).max(8192),
      maxEdge: z.coerce.number().int().min(64).max(8192),
      multipleOf: z.coerce.number().int().min(1).max(256),
      minPixels: z.coerce.number().int().min(0).max(67_108_864).default(0),
      maxPixels: z.coerce.number().int().min(0).max(67_108_864).default(0),
      maxAspectRatio: z.coerce.number().min(0).max(100).default(0),
    }),
    resolutions: z.array(z.enum(resolutionTiers)).optional(),
    customSize: z.boolean().optional(),
    qualities: z.array(z.string().trim().min(1).max(40)).max(12),
    maxN: z.coerce.number().int().min(1).max(maxImagesPerRequestLimit),
    promptHints: z.boolean(),
    extraParams: z.custom<Record<string, unknown>>(isPlainObject, "附加参数必须是 JSON 对象"),
  })
  .superRefine((value, ctx) => {
    const fail = (message: string, path: string): void => ctx.addIssue({ code: z.ZodIssueCode.custom, message, path: [path] });
    if (!value.textToImage && !value.imageEdit) {
      fail("文生图和图生图至少需要启用一项", "textToImage");
    }
    if ((value.sizeMode === "openai" || value.sizeMode === "aspect_ratio") && value.sizes.length === 0) {
      fail("请填写至少一个可用尺寸，或把尺寸模式改为不支持", "sizes");
    }
    if (value.pixels.maxPixels > 0 && value.pixels.maxPixels < value.pixels.minPixels) {
      fail("最大总像素不能小于最小总像素", "pixels");
    }
    const reserved = [...reservedRequestParams, value.sizeParam].filter((key) => key in (value.extraParams ?? {}));
    if (reserved.length > 0) {
      fail(`附加参数不能包含由系统控制的字段：${reserved.join("、")}`, "extraParams");
    }
    if ((reservedRequestParams as readonly string[]).includes(value.sizeParam)) {
      fail("尺寸字段名与系统字段冲突", "sizeParam");
    }
    if (JSON.stringify(value.extraParams ?? {}).length > 8000) {
      fail("附加参数过长", "extraParams");
    }
  });

const costPerImageSchema = z.coerce.number().min(0, "单张成本不能为负数").max(1000);
const sourceLabelSchema = z
  .string()
  .trim()
  .max(40, "来源标签最多 40 个字")
  .nullish()
  .transform((value) => value || null);

const creditPriceSchema = z.number().min(0, "价格不能为负数").max(1_000_000);
const modelPriceSchema = z.object({
  /** 按量计费；要求模型的渠道公布了 token 公式 */
  usage: z.boolean().default(false),
  base: creditPriceSchema,
  cells: z.record(z.string().max(60), creditPriceSchema).default({}),
  auto: creditPriceSchema.nullable().default(null),
  referenceSurcharge: creditPriceSchema.default(0),
});

export const createImageModelSchema = z.object({
  apiModel: z.string().trim().min(1, "API 模型名不能为空").max(200),
  displayName: z.string().trim().min(1, "显示名称不能为空").max(80),
  vendor: z.string().trim().max(40).default(""),
  description: z.string().trim().max(200).default(""),
  enabled: z.boolean().default(true),
  isDefault: z.boolean().default(false),
  costPerImage: costPerImageSchema,
  sourceLabel: sourceLabelSchema,
  price: modelPriceSchema.optional(),
  capabilities: modelCapabilitiesSchema,
  channels: z
    .array(
      z.object({
        channelId: z.string().trim().min(1).max(80),
        upstreamModel: nullableString,
      }),
    )
    .max(20)
    .default([]),
});

/** 列表里的快捷操作：启停、设为默认。其余修改走完整的 createImageModelSchema。 */
export const toggleImageModelSchema = z
  .object({ enabled: z.boolean().optional(), isDefault: z.literal(true).optional() })
  .strict();

export const bulkUpdateImageModelsSchema = z
  .object({
    ids: z.array(z.string().trim().min(1)).min(1, "请先选择模型").max(500),
    changes: z
      .object({
        description: z.string().trim().max(200, "简介最多 200 个字").optional(),
        costPerImage: costPerImageSchema.optional(),
        sourceLabel: z.string().trim().max(40, "来源标签最多 40 个字").nullable().optional(),
        enabled: z.boolean().optional(),
        price: modelPriceSchema.optional(),
      })
      .strict(),
    /** 按上游成本 × 汇率 × 加价逐个重新定价 */
    autoPrice: z.boolean().default(false),
    /** true 切换为按量计费，false 切换回各自原来的价格 */
    usagePricing: z.boolean().optional(),
  })
  .transform(({ autoPrice, changes, ids, usagePricing }) => {
    // 未提交的字段保持原值；sourceLabel 提交 null 表示恢复自动，因此只按 undefined 过滤
    return { autoPrice, ids, usagePricing, changes: Object.fromEntries(Object.entries(changes).filter(([, value]) => value !== undefined)) as typeof changes };
  })
  .refine(
    ({ autoPrice, changes, usagePricing }) => autoPrice || usagePricing !== undefined || Object.keys(changes).length > 0,
    "请至少选择一项要修改的内容",
  );

export const reorderImageModelsSchema = z.object({
  ids: z.array(z.string().trim().min(1)).min(1).max(500),
});

export const syncChannelModelsSchema = z.object({
  channelId: z.string().trim().min(1, "请选择渠道"),
  /** models 与 refresh 都不传时只返回渠道里的模型列表 */
  models: z.array(z.string().trim().min(1).max(200)).max(500).optional(),
  /** 用网关元数据刷新的已有模型 */
  refresh: z.array(z.string().trim().min(1).max(200)).max(500).optional(),
});

export const adjustCreditsSchema = z.object({
  amount: z
    .number()
    .int("数量必须是整数")
    .min(-10_000_000)
    .max(10_000_000)
    .refine((value) => value !== 0, "请填写充值或扣减的数量"),
  note: z.string().trim().min(1, "请填写备注").max(200),
});

export const listCreditEntriesSchema = z.object({
  userId: nullableString,
  q: nullableString,
  type: z
    .string()
    .optional()
    .transform((value) => creditEntryTypes.find((type) => type === value) ?? null),
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(30),
});

export const openAIOAuthExchangeSchema = z.object({
  sessionId: z.string().trim().min(1),
  code: z.string().trim().min(1),
  state: z.string().trim().min(1),
});

export const openAIOAuthStatusSchema = z.object({
  status: z.enum(["active", "disabled"]),
});

export const continueConversationSchema = z.object({
  prompt: z.string().trim().max(maxPromptLength, "prompt 过长").default(""),
  negativePrompt: nullableString,
  sourceImageId: nullableString,
  referenceImageId: nullableString,
  referenceImageIds: z.array(z.string()).max(maxReferenceImagesPerTask, `参考图最多 ${maxReferenceImagesPerTask} 张`).optional(),
  size: z.enum(sizeOptions).default("auto"),
  resolution: resolutionSchema,
  quality: qualitySchema,
  modelId: nullableString,
  expectedCredits: expectedCreditsSchema,
  quantity: z.union([z.literal(1), z.literal(2), z.literal(4)]).default(1),
  referenceStrength: z.coerce.number().min(0).max(1).default(0.65),
  styleStrength: z.coerce.number().min(0).max(1).default(0.7),
});

export const saveCanvasProjectSchema = z.object({
  name: z.string().trim().min(1).max(80).optional(),
  // 漏传不能当成清空；也不接受 null：读到 null 只能表示存着的内容已经损坏
  snapshot: z.unknown().refine((value) => value !== undefined && value !== null, "缺少画布内容"),
  ownerId: z.string().max(100).optional(),
  baseVersion: z.string().max(100).nullable().optional(),
  format: z.number().int().min(1).max(1_000_000).optional(),
});

export const updateConversationFixedPromptSchema = z.object({
  enabled: z.boolean().default(true),
  fixedPrompt: nullableString,
});

export const createTemplateFromConversationPromptSchema = z.object({
  conversationId: z.string().trim().min(1),
  name: z.string().trim().min(1, "模板名称不能为空").max(80, "模板名称最多 80 个字"),
  category: z.enum(templateCategories).default("company"),
  description: nullableString,
});

export const optimizePromptSchema = z.object({
  prompt: z.string().trim().min(1, "prompt 不能为空").max(maxPromptLength, "prompt 过长"),
  mode: z.enum(generationModes).default("text_to_image"),
  sizeLabel: z.string().trim().max(80).default("不限制"),
  templateName: nullableString,
  templateDescription: nullableString,
  variables: z.record(z.string().trim().max(80), z.string().trim().max(1000))
    .refine((value) => Object.keys(value).length <= 40, "模板变量过多")
    .default({}),
});

/** 邮箱统一按小写保存和比较 */
export const emailSchema = (problem = "邮箱格式不正确") => z.string({ required_error: problem, invalid_type_error: problem }).trim().email(problem).max(160, problem).transform((value) => value.toLowerCase());

export const registerSchema = z.object({
  email: emailSchema(),
  name: z.string().trim().min(1, "名称不能为空").max(60),
  password: z.string().min(8, "密码至少 8 位").max(200),
  bootstrapToken: z.string().trim().max(500).nullish().transform((value) => value || null),
  /** 开启了“注册需要邮箱验证码”时必填，格式在使用时检查 */
  emailCode: z.string().max(40, "验证码不正确").nullish().transform((value) => value || null),
});

export const loginSchema = z.object({
  email: z.string().trim().email("邮箱格式不正确").max(160).transform((value) => value.toLowerCase()),
  password: z.string().min(1, "请输入密码").max(200),
});

export const upsertUserGroupSchema = z.object({
  name: z.string().trim().min(1, "分组名称不能为空").max(60),
  monthlyQuota: z.coerce.number().int().min(0).max(10_000_000),
});

/** 当前账号的登录密码：新建、提升、降级、启用、禁用、删除管理员，以及退出其他登录时必填 */
const currentPasswordSchema = z.string().max(200, "登录密码不正确").optional();

export const deleteUserSchema = z.object({ currentPassword: currentPasswordSchema });

export const confirmPasswordSchema = z.object({ currentPassword: currentPasswordSchema });

export const updateUserSchema = z.object({
  currentPassword: currentPasswordSchema,
  name: z.string().trim().min(1).max(60).optional(),
  role: z.enum(userRoles).optional(),
  status: z.enum(userStatuses).optional(),
  // 不传表示保持原分组；null 才是移出分组（没有分组也没有单独额度的用户不限额）
  groupId: nullableString.optional(),
  monthlyQuota: z.number().int().min(0).max(10_000_000).nullable().optional(),
});

export const listAdminUsersQuerySchema = z.object({
  q: z.string().trim().max(160).optional().default(""),
  status: z
    .string()
    .optional()
    .transform((value) =>
      userStatuses.includes(value as (typeof userStatuses)[number])
        ? (value as (typeof userStatuses)[number])
        : null,
    ),
  role: z
    .string()
    .optional()
    .transform((value) =>
      userRoles.includes(value as (typeof userRoles)[number])
        ? (value as (typeof userRoles)[number])
        : null,
    ),
  groupId: nullableString,
  page: z.coerce.number().int().min(1).default(1),
  pageSize: z.coerce.number().int().min(10).max(100).default(50),
  sort: z
    .string()
    .optional()
    .transform((value) =>
      (["createdAt", "updatedAt", "name", "email"].includes(value ?? "") ? value ?? "createdAt" : "createdAt") as
        | "createdAt"
        | "updatedAt"
        | "name"
        | "email",
    ),
  direction: z
    .string()
    .optional()
    .transform((value) => (value === "asc" ? "asc" : "desc") as "asc" | "desc"),
});

export const createAdminUserSchema = z.object({
  currentPassword: currentPasswordSchema,
  email: z.string().trim().email("邮箱格式不正确").max(160).transform((value) => value.toLowerCase()),
  name: z.string().trim().min(1, "名称不能为空").max(60),
  password: z.string().min(8, "密码至少 8 位").max(200),
  role: z.enum(userRoles).default("member"),
  groupId: nullableString,
  monthlyQuota: z.number().int().min(0).max(10_000_000).nullable().default(null),
});
