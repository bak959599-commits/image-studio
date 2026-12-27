import crypto from "node:crypto";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createAdminLogSchema } from "./admin-log";
import { appConfig, PUBLIC_FILE_PREFIX } from "./config";
import {
  adjustBalance,
  createCreditSchema,
  creditMonth,
  migrateImageQuotasToCredits,
  readFunds,
  recordMonthlyResets,
  reserveTaskCredits,
  settleTaskCredits,
} from "./credit-ledger";
import type { CreditEntryType, UserFunds } from "./credit-ledger";
import { defaultPriceMarkup, defaultUsdCnyRate, derivedCredits, normalizePrice, settledCredits, wholeCredits } from "./pricing";
import type { PriceSettings, UsageTokens } from "./pricing";
import { auditTask } from "./reconcile";
import type { TaskAuditRow } from "./reconcile";
import { composeConversationPrompt, normalizeConversationFixedPrompt } from "./conversation-prompt";
import { titleFromPrompt } from "./conversation-title";
import { normalizeImageConcurrency } from "./concurrency";
import { createEmailCodeSchema } from "./email-code-store";
import { normalizeImageSizeOption } from "./image-options";
import { parseMailSettings } from "./mail-settings";
import type { MailSettings } from "./mail-settings";
import { modelLabel } from "./model-source";
import { normalizeProxyUrl, redactProxyUrl } from "./proxy";
import { isRechargeOpen, parseRechargeSettings } from "./recharge-settings";
import type { RechargeSettings } from "./recharge-settings";
import { createRechargeSchema } from "./recharge-store";
import { parseRedeemSettings } from "./redeem-settings";
import type { RedeemSettings } from "./redeem-settings";
import { createRedeemSchema } from "./redeem-store";
import { parseSiteIcon, publicSiteIcon } from "./site-icon-settings";
import type { SiteIcon } from "./site-icon-types";
import type {
  AdminStats,
  AdminUserListSummary,
  AdminUserPagination,
  CreditSettings,
  FinanceSummary,
  ModelFinance,
  PublicCreditEntry,
  CanvasProjectRow,
  ConversationMessageRow,
  ConversationRow,
  GenerationMode,
  GenerationTaskRow,
  GeneratedImageRow,
  ImageModelRow,
  ImageProvider,
  ImageModelChannelBinding,
  ImageProviderChannel,
  OpenAIOAuthAccountRow,
  OpenAIOAuthAccountStatus,
  OpenAIOAuthSessionRow,
  PublicAdminSettings,
  PublicCanvasProject,
  PublicConversation,
  PublicConversationMessage,
  PublicImageProviderChannel,
  PublicImage,
  PublicTask,
  PublicSourceImage,
  PublicOpenAIOAuthAccount,
  PublicTemplate,
  PublicUser,
  PublicUserGroup,
  SessionRow,
  SourceImageRow,
  TaskProgressStage,
  TaskStatus,
  TemplateCategory,
  TemplateVariableDefinition,
  TemplateRow,
  TemplateScope,
  UserGroupRow,
  UserRole,
  UserStatus,
  UserRow,
} from "./types";

let db: DatabaseSync | null = null;

export interface CreateTaskInput {
  userId: string | null;
  conversationId?: string | null;
  mode: GenerationMode;
  prompt: string;
  negativePrompt: string | null;
  size: string;
  quality?: string | null;
  modelId?: string | null;
  modelName?: string | null;
  costPerImage?: number;
  /** 单张积分价格；不传或为 0 时不扣费 */
  creditsPerImage?: number;
  /** 参考图附加费，每个任务收一次 */
  creditsSurcharge?: number;
  /** 按量计费：creditsPerImage 是未取整的单张预计费用，完成后按上游成本 × 该系数结算 */
  creditsPerUsd?: number | null;
  resolution?: string;
  /** 创建时确定并据此计价的尺寸，worker 原样发给模型；null 表示不指定 */
  requestedSize?: string | null;
  quantity: number;
  requestedConcurrency?: number | null;
  templateId: string | null;
  sourceImageId: string | null;
  referenceImageId?: string | null;
  referenceImageIds?: string[];
  referenceStrength: number;
  styleStrength: number;
  applyFixedPrompt?: boolean;
}

export interface CreateTemplateInput {
  ownerUserId?: string | null;
  name: string;
  category: TemplateCategory;
  description: string | null;
  defaultPrompt: string;
  defaultNegativePrompt: string | null;
  defaultSize: string;
  defaultReferenceStrength: number;
  defaultStyleStrength: number;
  sourceImageId: string | null;
  templateVariables?: TemplateVariableDefinition[];
}

export interface UpdateTemplateInput {
  name?: string;
  category?: TemplateCategory;
  description?: string | null;
  defaultPrompt?: string;
  defaultNegativePrompt?: string | null;
  defaultSize?: string;
  defaultReferenceStrength?: number;
  defaultStyleStrength?: number;
  sourceImageId?: string | null;
  templateVariables?: TemplateVariableDefinition[];
}

export interface ListImagesInput {
  userId?: string | null;
  isAdmin?: boolean;
  mode: GenerationMode | null;
  templateId: string | null;
  keyword: string | null;
  page: number;
  pageSize: number;
}

export interface ListTemplatesInput {
  userId?: string | null;
  category?: TemplateCategory | null;
  scope?: TemplateScope | "all";
}

export interface ListTasksInput {
  userId: string;
  isAdmin: boolean;
  statuses: TaskStatus[];
  limit: number;
}

export interface CreateUserInput {
  email: string;
  name: string;
  passwordHash: string;
  role: UserRole;
  groupId: string | null;
  monthlyQuota: number | null;
}

export interface UpdateUserInput {
  name?: string;
  role?: UserRole;
  status?: UserStatus;
  groupId?: string | null;
  monthlyQuota?: number | null;
}

export interface ListUsersInput {
  q?: string;
  status?: UserStatus | null;
  role?: UserRole | null;
  groupId?: string | null;
  page?: number;
  pageSize?: number;
  sort?: "createdAt" | "updatedAt" | "name" | "email";
  direction?: "asc" | "desc";
}

export interface ListUsersResult {
  users: UserRow[];
  pagination: AdminUserPagination;
  summary: AdminUserListSummary;
}

export type UserGroupWithStats = UserGroupRow & {
  member_count?: number | null;
  active_member_count?: number | null;
  month_used?: number | null;
};

type AppSettingKey =
  | "image_provider"
  | "sub2api_api_key"
  | "sub2api_base_url"
  | "openai_oauth_proxy_url"
  | "image_model"
  | "image_provider_channels"
  | "builtin_channel"
  | "builtin_channel_migrated"
  | "image_models_initialized"
  | "prompt_optimizer_model"
  | "prompt_optimizer_enabled"
  | "image_concurrency"
  | "image_timeout_streak"
  | "image_auto_degraded_at"
  | "image_retention_days"
  | "site_title"
  | "site_subtitle"
  | "registration_enabled"
  | "credit_unit"
  | "credit_show_yuan"
  | "usd_cny_rate"
  | "price_markup"
  | "credits_migrated"
  | "registration_default_group_id"
  | "recharge_settings"
  | "recharge_merchant_key"
  | "redeem_settings"
  | "mail_settings"
  | "mail_smtp_password"
  | "mail_tested"
  | "mail_status"
  | "site_notice"
  | "site_icon"
  | "site_icon_data";

function templateTextVariable(
  key: string,
  label: string,
  options: Partial<TemplateVariableDefinition> = {},
): TemplateVariableDefinition {
  return {
    key,
    label,
    type: options.type ?? "text",
    required: options.required ?? false,
    placeholder: options.placeholder ?? null,
    defaultValue: options.defaultValue ?? null,
    helperText: options.helperText ?? null,
    options: options.options ?? [],
  };
}

const builtInTemplates: Array<CreateTemplateInput & { id: string }> = [
  {
    id: "tpl_use_product_scene",
    name: "商品场景图",
    category: "use_case",
    description: "把商品处理成可直接用于电商展示的干净商业摄影图。",
    defaultPrompt:
      "生成一张电商商品场景图，真实商业摄影质感。产品名称：{产品名称}。标题文案：{标题文案}。品牌风格：{品牌风格}。背景风格：{背景风格}。构图要求：主体占画面 65%-75%，轮廓完整，边缘清晰，材质和真实阴影可见，背景干净，留出电商上架可用的呼吸感。灯光要求：柔和棚拍光、轻微轮廓光、不过曝。输出要求：高清、自然、不要多余文字、不要复杂道具、不要廉价促销感。",
    defaultNegativePrompt: "低清晰度，模糊，变形，多余文字，杂乱背景",
    defaultSize: "ecommerce_main_1_1",
    defaultReferenceStrength: 0.65,
    defaultStyleStrength: 0.7,
    sourceImageId: null,
    templateVariables: [
      templateTextVariable("产品名称", "产品名称", { required: true, placeholder: "例如：桌面空气净化器" }),
      templateTextVariable("品牌风格", "品牌风格", { placeholder: "例如：极简、科技、轻奢、自然" }),
      templateTextVariable("背景风格", "背景风格", { placeholder: "例如：白底、浅灰空间、家居台面" }),
      templateTextVariable("标题文案", "标题文案", { placeholder: "可留空，留空则不生成文字" }),
    ],
  },
  {
    id: "tpl_use_campaign_poster",
    name: "活动海报",
    category: "use_case",
    description: "适合促销、发布会、品牌活动的可加标题海报底图。",
    defaultPrompt:
      "生成一张活动海报，现代商业视觉。目标平台：{目标平台}。活动主题：{活动主题}。标题文案：{标题文案}。品牌风格：{品牌风格}。背景风格：{背景风格}。构图要求：单一强主视觉，主体和标题区层级明确，顶部或中部预留大标题安全区，边缘留白充足。画面要求：高级、清爽、有传播感，色调统一，适合后期叠加中文标题。输出要求：不要杂乱拼贴、不要错误文字、不要廉价促销感。",
    defaultNegativePrompt: "廉价促销风，文字乱码，低质感，过度装饰",
    defaultSize: "poster_2_3",
    defaultReferenceStrength: 0.55,
    defaultStyleStrength: 0.75,
    sourceImageId: null,
    templateVariables: [
      templateTextVariable("活动主题", "活动主题", { required: true, placeholder: "例如：618 新品限时活动" }),
      templateTextVariable("标题文案", "标题文案", { placeholder: "例如：新品上市 / 限时福利" }),
      templateTextVariable("目标平台", "目标平台", {
        type: "select",
        defaultValue: "通用海报",
        options: [
          { label: "通用海报", value: "通用海报" },
          { label: "抖音", value: "抖音" },
          { label: "小红书", value: "小红书" },
          { label: "公众号", value: "公众号" },
        ],
      }),
      templateTextVariable("品牌风格", "品牌风格", { placeholder: "例如：科技感、年轻活力、轻奢" }),
      templateTextVariable("背景风格", "背景风格", { placeholder: "例如：渐变光影、展台空间、节日氛围" }),
    ],
  },
  {
    id: "tpl_use_avatar",
    name: "品牌头像",
    category: "use_case",
    description: "适合品牌账号、人物头像和社媒形象。",
    defaultPrompt:
      "生成一个干净现代的品牌头像，适合社交媒体账号使用。品牌名称：{品牌名称}。品牌风格：{品牌风格}。图形方向：{图形方向}。构图要求：中心构图，主体占比清晰，边缘完整，小尺寸下仍然可辨认。视觉要求：几何关系稳定，颜色克制，有品牌识别度，不要复杂背景，不要多余文字。",
    defaultNegativePrompt: "夸张表情，低清晰度，比例错误，复杂背景",
    defaultSize: "ecommerce_main_1_1",
    defaultReferenceStrength: 0.6,
    defaultStyleStrength: 0.7,
    sourceImageId: null,
    templateVariables: [
      templateTextVariable("品牌名称", "品牌名称", { placeholder: "例如：Image Studio" }),
      templateTextVariable("品牌风格", "品牌风格", { placeholder: "例如：极简、温暖、科技、专业" }),
      templateTextVariable("图形方向", "图形方向", { placeholder: "例如：抽象符号、字母标、产品轮廓" }),
    ],
  },
  {
    id: "tpl_platform_xhs_cover",
    name: "小红书封面",
    category: "platform",
    description: "3:4 首图封面，偏生活感、干净明亮、保留标题区。",
    defaultPrompt:
      "生成一张小红书笔记封面图，3:4 竖版首图。内容主题：{内容主题}。标题文案：{标题文案}。主体描述：{主体描述}。品牌风格：{品牌风格}。背景风格：{背景风格}。构图要求：第一眼能看懂主题，主体位于中上区域，标题安全区清晰，文字区域不要压住主体。画面要求：明亮干净，生活方式质感，真实自然，留白舒服，适合信息流点击。输出要求：高清、可发布、不要低质营销感、不要拥挤排版。",
    defaultNegativePrompt: "字体乱码，拥挤，低质感，过暗，过度锐化",
    defaultSize: "xhs_cover_3_4",
    defaultReferenceStrength: 0.6,
    defaultStyleStrength: 0.72,
    sourceImageId: null,
    templateVariables: [
      templateTextVariable("内容主题", "内容主题", { required: true, placeholder: "例如：春季通勤包推荐" }),
      templateTextVariable("标题文案", "标题文案", { placeholder: "例如：通勤包怎么选" }),
      templateTextVariable("主体描述", "主体描述", { placeholder: "例如：一只米白色托特包" }),
      templateTextVariable("品牌风格", "品牌风格", { placeholder: "例如：温柔、生活感、清爽" }),
      templateTextVariable("背景风格", "背景风格", { placeholder: "例如：咖啡桌、卧室、街角自然光" }),
    ],
  },
  {
    id: "tpl_platform_wechat_header",
    name: "公众号封面图",
    category: "platform",
    description: "2.35:1 横版封面，强调文章标题区和信息流裁切安全。",
    defaultPrompt:
      "生成一张公众号文章封面图，横版构图，比例约 2.35:1，适合微信文章列表和分享卡片。文章主题：{文章主题}。标题文案：{标题文案}。主体元素：{主体元素}。品牌风格：{品牌风格}。背景风格：{背景风格}。构图要求：主视觉靠左或靠右，另一侧预留干净标题安全区，主体不要贴边，边缘留足裁切安全边距。画面要求：克制、专业、高级编辑封面感，信息密度适中，适合公众号信息流展示。输出要求：高清、干净、不要生成无意义小字、不要廉价模板感。",
    defaultNegativePrompt: "密集文字，画面拥挤，低清晰度，强烈眩光",
    defaultSize: "wechat_cover_235_1",
    defaultReferenceStrength: 0.55,
    defaultStyleStrength: 0.68,
    sourceImageId: null,
    templateVariables: [
      templateTextVariable("文章主题", "文章主题", { required: true, placeholder: "例如：AI 图片工作流升级指南" }),
      templateTextVariable("标题文案", "标题文案", { placeholder: "可留空，后期手动加字" }),
      templateTextVariable("主体元素", "主体元素", { placeholder: "例如：抽象光束、产品轮廓、办公桌面" }),
      templateTextVariable("品牌风格", "品牌风格", { placeholder: "例如：理性、科技、克制、商业" }),
      templateTextVariable("背景风格", "背景风格", { placeholder: "例如：抽象光影、办公空间、极简展台" }),
    ],
  },
  {
    id: "tpl_platform_douyin_cover",
    name: "抖音封面",
    category: "platform",
    description: "9:16 竖版封面，强对比、主体居中、适合标题叠加。",
    defaultPrompt:
      "生成一张抖音短视频封面，9:16 竖版。视频主题：{视频主题}。标题文案：{标题文案}。主体描述：{主体描述}。情绪氛围：{情绪氛围}。构图要求：主体居中偏上，脸部或产品足够大，顶部和中部保留醒目标题安全区，底部避开平台 UI 区域。画面要求：强对比、第一眼抓人、背景干净、信息层级明确。输出要求：高清锐利，不要杂乱直播间感，不要无意义文字。",
    defaultNegativePrompt: "杂乱背景，低清晰度，变形，文字乱码",
    defaultSize: "douyin_cover_9_16",
    defaultReferenceStrength: 0.58,
    defaultStyleStrength: 0.76,
    sourceImageId: null,
    templateVariables: [
      templateTextVariable("视频主题", "视频主题", { required: true, placeholder: "例如：新手 3 步拍出高级产品图" }),
      templateTextVariable("标题文案", "标题文案", { placeholder: "例如：3步拍出高级感" }),
      templateTextVariable("主体描述", "主体描述", { placeholder: "例如：拿着相机的年轻创作者" }),
      templateTextVariable("情绪氛围", "情绪氛围", {
        type: "select",
        defaultValue: "强冲击",
        options: [
          { label: "强冲击", value: "强冲击" },
          { label: "高级冷静", value: "高级冷静" },
          { label: "轻松生活感", value: "轻松生活感" },
          { label: "专业可信", value: "专业可信" },
        ],
      }),
    ],
  },
  {
    id: "tpl_platform_ecommerce_main",
    name: "电商主图",
    category: "platform",
    description: "1:1 白底或浅背景主图，突出产品占比、材质和阴影。",
    defaultPrompt:
      "生成一张电商主图，1:1 方图。产品名称：{产品名称}。产品卖点：{产品卖点}。品牌风格：{品牌风格}。背景风格：{背景风格}。构图要求：产品占画面 70%-80%，完整展示轮廓，正面或 3/4 角度，边缘清晰，适合电商货架浏览。材质与灯光：真实材质细节，柔光棚拍，轻微轮廓光，真实接触阴影。输出要求：白底或浅色干净背景，不要多余文字，不要复杂道具，不要产品变形。",
    defaultNegativePrompt: "杂乱背景，过度装饰，产品变形，边缘缺失，低清晰度，文字乱码",
    defaultSize: "ecommerce_main_1_1",
    defaultReferenceStrength: 0.72,
    defaultStyleStrength: 0.64,
    sourceImageId: null,
    templateVariables: [
      templateTextVariable("产品名称", "产品名称", { required: true, placeholder: "例如：便携榨汁杯" }),
      templateTextVariable("产品卖点", "产品卖点", { type: "textarea", placeholder: "例如：无线便携、易清洗、磨砂质感" }),
      templateTextVariable("品牌风格", "品牌风格", { placeholder: "例如：极简科技、轻奢、母婴友好" }),
      templateTextVariable("背景风格", "背景风格", {
        type: "select",
        defaultValue: "纯白背景",
        options: [
          { label: "纯白背景", value: "纯白背景" },
          { label: "浅灰摄影棚", value: "浅灰摄影棚" },
          { label: "柔和家居台面", value: "柔和家居台面" },
          { label: "高级展台空间", value: "高级展台空间" },
        ],
      }),
    ],
  },
  {
    id: "tpl_platform_product_detail",
    name: "商品详情图",
    category: "platform",
    description: "适合卖点解释、局部特写和详情页视觉模块。",
    defaultPrompt:
      "生成一张商品详情页视觉图。详情图比例：{详情图比例}。产品名称：{产品名称}。核心卖点：{核心卖点}。展示方式：{展示方式}。品牌风格：{品牌风格}。构图要求：围绕一个卖点组织画面，主体清晰，局部细节真实，预留短说明文字区。画面要求：高级电商详情页质感，背景干净，信息层级清楚，不要把文字和图标塞满画面。输出要求：高清、可信、产品不变形。",
    defaultNegativePrompt: "文字乱码，信息拥挤，产品变形，低清晰度，廉价促销风",
    defaultSize: "ecommerce_vertical_3_4",
    defaultReferenceStrength: 0.68,
    defaultStyleStrength: 0.68,
    sourceImageId: null,
    templateVariables: [
      templateTextVariable("产品名称", "产品名称", { required: true, placeholder: "例如：人体工学办公椅" }),
      templateTextVariable("核心卖点", "核心卖点", { required: true, placeholder: "例如：腰部支撑、透气网布、可调扶手" }),
      templateTextVariable("展示方式", "展示方式", {
        type: "select",
        defaultValue: "卖点场景展示",
        options: [
          { label: "卖点场景展示", value: "卖点场景展示" },
          { label: "局部特写", value: "局部特写" },
          { label: "结构拆解感", value: "结构拆解感" },
          { label: "使用前后对比", value: "使用前后对比" },
        ],
      }),
      templateTextVariable("详情图比例", "详情图比例", {
        type: "select",
        defaultValue: "3:4",
        options: [
          { label: "3:4", value: "3:4" },
          { label: "4:5", value: "4:5" },
        ],
      }),
      templateTextVariable("品牌风格", "品牌风格", { placeholder: "例如：专业、科技、温暖、轻奢" }),
    ],
  },
];

function castRows<T>(rows: unknown): T[] {
  return rows as T[];
}

function castRow<T>(row: unknown): T | null {
  return (row as T | undefined) ?? null;
}

export function getDb(): DatabaseSync {
  if (db) {
    return db;
  }

  mkdirSync(path.dirname(appConfig.databasePath), { recursive: true });
  const database = new DatabaseSync(appConfig.databasePath);
  try {
    // 应用和 worker 是两个进程，写入冲突时等待而不是立即报 database is locked。
    database.exec("PRAGMA busy_timeout = 10000;");
    database.exec("PRAGMA journal_mode = WAL;");
    database.exec("PRAGMA foreign_keys = ON;");
    // 放进同一个写事务，避免两个进程同时启动时重复 ALTER TABLE。
    database.exec("BEGIN IMMEDIATE");
    initializeSchema(database);
    seedTemplates(database);
    database.exec("COMMIT");
  } catch (error) {
    database.close();
    throw error;
  }
  db = database;
  return db;
}

export function closeDb(): void {
  db?.close();
  db = null;
}

export function createId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replaceAll("-", "").slice(0, 18)}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

function localDateKey(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function startOfLocalDay(date = new Date()): string {
  const start = new Date(date);
  start.setHours(0, 0, 0, 0);
  return start.toISOString();
}

function startOfLocalWeek(date = new Date()): string {
  const start = new Date(date);
  const day = start.getDay() || 7;
  start.setDate(start.getDate() - day + 1);
  start.setHours(0, 0, 0, 0);
  return start.toISOString();
}

function initializeSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS generation_tasks (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      conversation_id TEXT,
      mode TEXT NOT NULL CHECK (mode IN ('text_to_image', 'image_to_image', 'edit_image')),
      status TEXT NOT NULL CHECK (status IN ('queued', 'processing', 'succeeded', 'failed')),
      progress_stage TEXT NOT NULL DEFAULT 'queued',
      prompt TEXT NOT NULL,
      fixed_prompt TEXT,
      prompt_suffix TEXT,
      negative_prompt TEXT,
      size TEXT NOT NULL,
      quantity INTEGER NOT NULL CHECK (quantity IN (1, 2, 4)),
      requested_concurrency INTEGER,
      template_id TEXT,
      source_image_id TEXT,
      reference_image_id TEXT,
      reference_strength REAL NOT NULL DEFAULT 0.6,
      style_strength REAL NOT NULL DEFAULT 0.7,
      cost_estimate REAL NOT NULL DEFAULT 0,
      error_message TEXT,
      created_at TEXT NOT NULL,
      started_at TEXT,
      completed_at TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_generation_tasks_status_created
      ON generation_tasks (status, created_at);

    CREATE INDEX IF NOT EXISTS idx_generation_tasks_created
      ON generation_tasks (created_at);

    CREATE TABLE IF NOT EXISTS generated_images (
      id TEXT PRIMARY KEY,
      task_id TEXT NOT NULL,
      file_path TEXT NOT NULL,
      width INTEGER NOT NULL,
      height INTEGER NOT NULL,
      prompt TEXT NOT NULL,
      mode TEXT NOT NULL CHECK (mode IN ('text_to_image', 'image_to_image', 'edit_image')),
      template_id TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (task_id) REFERENCES generation_tasks(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_generated_images_created
      ON generated_images (created_at);

    CREATE INDEX IF NOT EXISTS idx_generated_images_mode
      ON generated_images (mode);

    CREATE INDEX IF NOT EXISTS idx_generated_images_task
      ON generated_images (task_id, created_at);

    CREATE INDEX IF NOT EXISTS idx_generated_images_template
      ON generated_images (template_id);

    CREATE TABLE IF NOT EXISTS source_images (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      file_path TEXT NOT NULL,
      width INTEGER NOT NULL DEFAULT 0,
      height INTEGER NOT NULL DEFAULT 0,
      original_name TEXT,
      mime_type TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS canvas_projects (
      id TEXT PRIMARY KEY,
      user_id TEXT UNIQUE,
      name TEXT NOT NULL,
      snapshot_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS templates (
      id TEXT PRIMARY KEY,
      owner_user_id TEXT,
      name TEXT NOT NULL,
      category TEXT NOT NULL CHECK (category IN ('use_case', 'platform', 'company')),
      description TEXT,
      default_prompt TEXT NOT NULL,
      default_negative_prompt TEXT,
      default_size TEXT NOT NULL,
      default_reference_strength REAL NOT NULL DEFAULT 0.6,
      default_style_strength REAL NOT NULL DEFAULT 0.7,
      source_image_id TEXT,
      template_variables TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_templates_category
      ON templates (category);

    CREATE TABLE IF NOT EXISTS usage_daily (
      date TEXT PRIMARY KEY,
      total_tasks INTEGER NOT NULL DEFAULT 0,
      succeeded_tasks INTEGER NOT NULL DEFAULT 0,
      failed_tasks INTEGER NOT NULL DEFAULT 0,
      total_images INTEGER NOT NULL DEFAULT 0,
      estimated_cost REAL NOT NULL DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS conversations (
      id TEXT PRIMARY KEY,
      user_id TEXT,
      title TEXT NOT NULL,
      fixed_prompt_enabled INTEGER NOT NULL DEFAULT 0,
      fixed_prompt TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_conversations_updated
      ON conversations (updated_at);

    CREATE TABLE IF NOT EXISTS conversation_messages (
      id TEXT PRIMARY KEY,
      conversation_id TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant')),
      content TEXT NOT NULL,
      task_id TEXT,
      image_id TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_conversation_messages_conversation
      ON conversation_messages (conversation_id, created_at);

    CREATE TABLE IF NOT EXISTS user_groups (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL UNIQUE,
      monthly_quota INTEGER NOT NULL DEFAULT 100,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('admin', 'member')),
      status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'disabled')),
      group_id TEXT,
      monthly_quota INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (group_id) REFERENCES user_groups(id) ON DELETE SET NULL
    );

    CREATE INDEX IF NOT EXISTS idx_users_group
      ON users (group_id);

    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL,
      FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_sessions_token
      ON sessions (token_hash);

    CREATE TABLE IF NOT EXISTS openai_oauth_accounts (
      id TEXT PRIMARY KEY,
      email TEXT,
      account_id TEXT,
      user_id TEXT,
      organization_id TEXT,
      plan_type TEXT,
      client_id TEXT NOT NULL,
      access_token_ciphertext TEXT NOT NULL,
      refresh_token_ciphertext TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('active', 'error', 'disabled')),
      last_error TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_openai_oauth_accounts_status
      ON openai_oauth_accounts (status, expires_at);

    CREATE INDEX IF NOT EXISTS idx_openai_oauth_accounts_account
      ON openai_oauth_accounts (account_id);

    CREATE TABLE IF NOT EXISTS openai_oauth_sessions (
      id TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      code_verifier TEXT NOT NULL,
      redirect_uri TEXT NOT NULL,
      client_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_openai_oauth_sessions_expires
      ON openai_oauth_sessions (expires_at);

    CREATE TABLE IF NOT EXISTS image_models (
      id TEXT PRIMARY KEY,
      api_model TEXT NOT NULL,
      display_name TEXT NOT NULL,
      vendor TEXT NOT NULL DEFAULT '',
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      is_default INTEGER NOT NULL DEFAULT 0,
      sort_order INTEGER NOT NULL DEFAULT 0,
      cost_per_image REAL NOT NULL DEFAULT 0,
      capabilities_json TEXT NOT NULL,
      channels_json TEXT NOT NULL DEFAULT '[]',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);
  ensureColumn(database, "generation_tasks", "user_id", "TEXT");
  ensureColumn(database, "generation_tasks", "conversation_id", "TEXT");
  ensureColumn(database, "generation_tasks", "progress_stage", "TEXT NOT NULL DEFAULT 'queued'");
  ensureColumn(database, "generation_tasks", "fixed_prompt", "TEXT");
  ensureColumn(database, "generation_tasks", "prompt_suffix", "TEXT");
  ensureColumn(database, "generation_tasks", "requested_concurrency", "INTEGER");
  ensureColumn(database, "generation_tasks", "reference_image_id", "TEXT");
  ensureColumn(database, "generation_tasks", "reference_image_ids", "TEXT");
  ensureColumn(database, "generation_tasks", "model_id", "TEXT");
  ensureColumn(database, "generation_tasks", "model_name", "TEXT");
  ensureColumn(database, "generation_tasks", "quality", "TEXT");
  ensureColumn(database, "generation_tasks", "heartbeat_at", "TEXT");
  ensureColumn(database, "generation_tasks", "image_count", "INTEGER");
  ensureColumn(database, "generation_tasks", "resolution", "TEXT");
  ensureColumn(database, "generation_tasks", "requested_size", "TEXT");
  ensureColumn(database, "generation_tasks", "reference_count", "INTEGER");
  ensureColumn(database, "generation_tasks", "credits_per_image", "INTEGER");
  ensureColumn(database, "generation_tasks", "credits_surcharge", "INTEGER");
  ensureColumn(database, "generation_tasks", "credits_charged", "INTEGER");
  ensureColumn(database, "generation_tasks", "credits_per_usd", "REAL");
  ensureColumn(database, "generation_tasks", "credits_quoted", "INTEGER");
  // 上游成本现在记录在 task_finance；这四列只为迁移旧数据保留
  ensureColumn(database, "generation_tasks", "upstream_cost_usd", "REAL");
  ensureColumn(database, "generation_tasks", "upstream_text_tokens_in", "INTEGER");
  ensureColumn(database, "generation_tasks", "upstream_image_tokens_in", "INTEGER");
  ensureColumn(database, "generation_tasks", "upstream_image_tokens_out", "INTEGER");
  ensureColumn(database, "generated_images", "pixel_width", "INTEGER");
  ensureColumn(database, "generated_images", "pixel_height", "INTEGER");
  ensureColumn(database, "users", "credit_balance", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(database, "users", "admin_since", "TEXT");
  // 加上这一列的同时清空会话，只会执行一次。这个版本换了 Cookie 的名字，所有人本来就要重新登录；
  // 会话表只存令牌的摘要，不清空的话，之前复制了别人 Cookie 的人把名字换成新的还能继续使用
  if (ensureColumn(database, "sessions", "confirm_failures", "INTEGER NOT NULL DEFAULT 0")) {
    database.exec("DELETE FROM sessions");
  }
  ensureColumn(database, "image_models", "price_json", "TEXT");
  ensureColumn(database, "image_models", "gateway_json", "TEXT");
  const addedGatewayChannel = ensureColumn(database, "image_models", "gateway_channel_id", "TEXT");
  ensureColumn(database, "image_models", "source_label", "TEXT");
  ensureColumn(database, "templates", "owner_user_id", "TEXT");
  ensureColumn(database, "templates", "template_variables", "TEXT");
  ensureColumn(database, "source_images", "user_id", "TEXT");
  ensureColumn(database, "conversations", "user_id", "TEXT");
  ensureColumn(database, "conversations", "fixed_prompt_enabled", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(database, "conversations", "fixed_prompt", "TEXT");
  ensureColumn(database, "users", "status", "TEXT NOT NULL DEFAULT 'active'");
  ensureColumn(database, "users", "monthly_quota", "INTEGER");
  ensureColumn(database, "canvas_projects", "version", "TEXT");
  ensureColumn(database, "canvas_projects", "snapshot_format", "INTEGER");
  database.exec(`
    CREATE INDEX IF NOT EXISTS idx_generation_tasks_user
      ON generation_tasks (user_id, created_at);

    CREATE INDEX IF NOT EXISTS idx_generation_tasks_conversation
      ON generation_tasks (conversation_id, created_at);

    CREATE INDEX IF NOT EXISTS idx_templates_owner
      ON templates (owner_user_id, created_at);

    CREATE INDEX IF NOT EXISTS idx_users_status
      ON users (status, created_at);

    CREATE INDEX IF NOT EXISTS idx_canvas_projects_user
      ON canvas_projects (user_id);
  `);
  if (addedGatewayChannel) {
    backfillGatewayChannels(database);
  }
  createCreditSchema(database);
  ensureColumn(database, "credit_ledger", "recharge_order_no", "TEXT");
  createRechargeSchema(database);
  ensureColumn(database, "credit_ledger", "redeem_code_id", "TEXT");
  createRedeemSchema(database);
  createEmailCodeSchema(database);
  createAdminLogSchema(database);
  seedDefaultGroups(database);
  migrateToCredits(database);
  createFinanceSchema(database);
}

/** 返回是否新增了该列 */
function ensureColumn(database: DatabaseSync, tableName: string, columnName: string, definition: string): boolean {
  const columns = castRows<{ name: string }>(database.prepare(`PRAGMA table_info(${tableName})`).all());
  if (columns.some((column) => column.name === columnName)) {
    return false;
  }
  database.exec(`ALTER TABLE ${tableName} ADD COLUMN ${columnName} ${definition}`);
  return true;
}

/** 旧数据没有记录网关元数据来自哪个渠道：导入时最先绑定的就是来源渠道；未绑定渠道的模型按内置网关处理 */
function backfillGatewayChannels(database: DatabaseSync): void {
  const models = castRows<{ id: string; channels_json: string }>(
    database.prepare("SELECT id, channels_json FROM image_models WHERE gateway_json IS NOT NULL").all(),
  );
  for (const model of models) {
    let channels: unknown = null;
    try {
      channels = JSON.parse(model.channels_json);
    } catch {
      // 按未绑定处理
    }
    const [source] = Array.isArray(channels) ? (channels as ImageModelChannelBinding[]) : [];
    database
      .prepare("UPDATE image_models SET gateway_channel_id = ? WHERE id = ?")
      .run(source?.channelId ?? (hasBuiltinChannel() ? builtinChannelId : null), model.id);
  }
}

/** 早期任务没有 credits_quoted，当时的单价都是整数 */
const quotedSql = "COALESCE(credits_quoted, credits_per_image * quantity + COALESCE(credits_surcharge, 0))";
const taskFinanceSelect = `
  SELECT id, user_id, model_id, model_name, status,
    CASE WHEN status = 'succeeded' THEN COALESCE(image_count, quantity) ELSE 0 END,
    COALESCE(credits_charged, 0), cost_estimate, COALESCE(reference_count, 0), created_at,
    ${quotedSql}, credits_per_usd
`;
const taskFinanceColumns =
  "task_id, user_id, model_id, model_name, status, images, credits_charged, estimated_cost_usd, reference_count, created_at, credits_quoted, credits_per_usd";

/**
 * 每个任务一行的收入与成本，供统计使用。独立于 generation_tasks：删除会话会删掉任务，但不能抹掉账目。
 * status 只在任务创建和结束时更新，未结束的一律视为进行中。
 */
function createFinanceSchema(database: DatabaseSync): void {
  database.exec(`
    CREATE TABLE IF NOT EXISTS task_finance (
      task_id TEXT PRIMARY KEY,
      user_id TEXT,
      model_id TEXT,
      model_name TEXT,
      channel_id TEXT,
      channel_name TEXT,
      status TEXT NOT NULL,
      images INTEGER NOT NULL DEFAULT 0,
      credits_charged INTEGER NOT NULL DEFAULT 0,
      estimated_cost_usd REAL NOT NULL DEFAULT 0,
      upstream_cost_usd REAL,
      reference_count INTEGER NOT NULL DEFAULT 0,
      text_tokens_in INTEGER,
      image_tokens_in INTEGER,
      image_tokens_out INTEGER,
      created_at TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_task_finance_created ON task_finance (created_at);
  `);
  // 报价（上限）和每 1 美元成本收取的积分，用于核对加价
  ensureColumn(database, "task_finance", "credits_per_usd", "REAL");
  if (ensureColumn(database, "task_finance", "credits_quoted", "INTEGER")) {
    database.exec(`
      UPDATE task_finance SET credits_quoted = (
        SELECT ${quotedSql} FROM generation_tasks WHERE id = task_finance.task_id
      )
    `);
  }
  database.exec(`
    INSERT OR IGNORE INTO task_finance (
      ${taskFinanceColumns}, upstream_cost_usd, text_tokens_in, image_tokens_in, image_tokens_out
    )
    ${taskFinanceSelect}, upstream_cost_usd, upstream_text_tokens_in, upstream_image_tokens_in, upstream_image_tokens_out
    FROM generation_tasks;
  `);
}

/** 任务创建、结束后同步到 task_finance；上游成本由 recordTaskUpstreamUsage 单独写入 */
function syncTaskFinance(taskId: string): void {
  getDb()
    .prepare(
      `
      INSERT INTO task_finance (${taskFinanceColumns})
      ${taskFinanceSelect} FROM generation_tasks WHERE id = ?
      ON CONFLICT(task_id) DO UPDATE SET
        status = excluded.status,
        images = excluded.images,
        credits_charged = excluded.credits_charged,
        estimated_cost_usd = excluded.estimated_cost_usd
    `,
    )
    .run(taskId);
}

/** 升级前按张数计额度、所有模型同价；用统一的 COST_PER_IMAGE 折算为积分。新库同样经过这一步。 */
function migrateToCredits(database: DatabaseSync): void {
  const migrated = database.prepare("SELECT 1 FROM app_settings WHERE key = 'credits_migrated'").get();
  if (migrated) {
    return;
  }
  const factor = derivedCredits(appConfig.costPerImage, defaultUsdCnyRate);
  migrateImageQuotasToCredits(database, factor, monthStartIso());
  const models = castRows<{ id: string; cost_per_image: number }>(
    database.prepare("SELECT id, cost_per_image FROM image_models WHERE price_json IS NULL").all(),
  );
  for (const model of models) {
    // 成本为 0 表示未知：按统一单价折算，与升级前“每张占 1 个额度”一致
    const base = model.cost_per_image > 0 ? derivedCredits(model.cost_per_image, defaultUsdCnyRate) : factor;
    const price = normalizePrice({ base });
    database.prepare("UPDATE image_models SET price_json = ? WHERE id = ?").run(JSON.stringify(price), model.id);
  }
  database
    .prepare("INSERT INTO app_settings (key, value, updated_at) VALUES ('credits_migrated', ?, ?)")
    .run(String(factor), nowIso());
}

/** 写事务；可嵌套调用，内层复用外层事务 */
export function atomic<T>(run: (database: DatabaseSync) => T): T {
  const database = getDb() as DatabaseSync & { isTransaction: boolean };
  if (database.isTransaction) {
    return run(database);
  }
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = run(database);
    database.exec("COMMIT");
    return result;
  } catch (error) {
    // 磁盘写满等情况下 SQLite 已经自动回滚，再执行 ROLLBACK 会抛出另一个错误，盖掉真正的原因
    if (database.isTransaction) {
      database.exec("ROLLBACK");
    }
    throw error;
  }
}

function seedDefaultGroups(database: DatabaseSync): void {
  const id = "grp_default";
  const now = nowIso();
  database
    .prepare(
      `
      INSERT OR IGNORE INTO user_groups (id, name, monthly_quota, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `,
    )
    .run(id, "默认分组", 100, now, now);
}

export function countUsers(): number {
  const row = castRow<{ count: number }>(getDb().prepare("SELECT COUNT(*) AS count FROM users").get());
  return row?.count ?? 0;
}

export function getDefaultGroup(): UserGroupRow {
  const group = castRow<UserGroupRow>(
    getDb().prepare("SELECT * FROM user_groups WHERE id = 'grp_default' LIMIT 1").get(),
  );
  if (!group) {
    seedDefaultGroups(getDb());
    const seeded = castRow<UserGroupRow>(
      getDb().prepare("SELECT * FROM user_groups WHERE id = 'grp_default' LIMIT 1").get(),
    );
    if (!seeded) {
      throw new Error("默认分组初始化失败");
    }
    return seeded;
  }
  return group;
}

export function listUserGroups(): UserGroupRow[] {
  return castRows<UserGroupRow>(
    getDb().prepare("SELECT * FROM user_groups ORDER BY created_at ASC LIMIT 200").all(),
  );
}

export function listUserGroupsWithStats(): UserGroupWithStats[] {
  return castRows<UserGroupWithStats>(
    getDb()
      .prepare(
        `
        SELECT
          ug.*,
          COUNT(u.id) AS member_count,
          SUM(CASE WHEN u.status = 'active' THEN 1 ELSE 0 END) AS active_member_count,
          COALESCE(SUM(used.credits), 0) AS month_used
        FROM user_groups ug
        LEFT JOIN users u ON u.group_id = ug.id
        LEFT JOIN (
          SELECT user_id, -SUM(allowance_delta) AS credits FROM credit_ledger WHERE allowance_month = ? GROUP BY user_id
        ) used ON used.user_id = u.id
        GROUP BY ug.id
        ORDER BY ug.created_at ASC
        LIMIT 500
      `,
      )
      .all(creditMonth()),
  );
}

export function getUserGroup(id: string): UserGroupRow | null {
  return castRow<UserGroupRow>(
    getDb().prepare("SELECT * FROM user_groups WHERE id = ? LIMIT 1").get(id),
  );
}

export function createUserGroup(input: { name: string; monthlyQuota: number }): UserGroupRow {
  const id = createId("grp");
  const createdAt = nowIso();
  getDb()
    .prepare(
      "INSERT INTO user_groups (id, name, monthly_quota, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
    )
    .run(id, input.name, input.monthlyQuota, createdAt, createdAt);

  const group = getUserGroup(id);
  if (!group) {
    throw new Error("分组创建失败");
  }
  return group;
}

export function updateUserGroup(id: string, input: { name?: string; monthlyQuota?: number }): UserGroupRow {
  const existing = getUserGroup(id);
  if (!existing) {
    throw new Error("分组不存在");
  }

  getDb()
    .prepare("UPDATE user_groups SET name = ?, monthly_quota = ?, updated_at = ? WHERE id = ?")
    .run(input.name ?? existing.name, input.monthlyQuota ?? existing.monthly_quota, nowIso(), id);

  const updated = getUserGroup(id);
  if (!updated) {
    throw new Error("分组更新失败");
  }
  return updated;
}

export function createUser(input: CreateUserInput): UserRow {
  const id = createId("usr");
  const createdAt = nowIso();
  const isFirst = countUsers() === 0;
  getDb()
    .prepare(
      `
      INSERT INTO users (
        id, email, name, password_hash, role, status, group_id, monthly_quota, created_at, updated_at, admin_since
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    )
    .run(
      id,
      input.email.toLowerCase(),
      input.name,
      input.passwordHash,
      input.role,
      "active",
      input.groupId,
      input.monthlyQuota,
      createdAt,
      createdAt,
      input.role === "admin" && !isFirst ? createdAt : null,
    );

  const user = getUserById(id);
  if (!user) {
    throw new Error("用户创建失败");
  }
  return user;
}

export function getUserById(id: string): UserRow | null {
  return castRow<UserRow>(getDb().prepare("SELECT * FROM users WHERE id = ? LIMIT 1").get(id));
}

export function getUserByEmail(email: string): UserRow | null {
  return castRow<UserRow>(
    getDb().prepare("SELECT * FROM users WHERE email = ? LIMIT 1").get(email.toLowerCase()),
  );
}

export function listUsers(): UserRow[] {
  return listUsersPage({ page: 1, pageSize: 500 }).users;
}

export function listUsersPage(input: ListUsersInput = {}): ListUsersResult {
  const page = Math.max(1, Math.floor(input.page ?? 1));
  const pageSize = Math.min(100, Math.max(10, Math.floor(input.pageSize ?? 50)));
  const direction = input.direction === "asc" ? "ASC" : "DESC";
  const sortColumns: Record<NonNullable<ListUsersInput["sort"]>, string> = {
    createdAt: "u.created_at",
    updatedAt: "u.updated_at",
    name: "u.name",
    email: "u.email",
  };
  const orderBy = sortColumns[input.sort ?? "createdAt"] ?? sortColumns.createdAt;
  const where: string[] = [];
  const params: Array<string | number | null> = [];
  const keyword = input.q?.trim().toLowerCase();

  if (keyword) {
    where.push("(LOWER(u.name) LIKE ? OR LOWER(u.email) LIKE ? OR LOWER(COALESCE(ug.name, '')) LIKE ?)");
    const pattern = `%${keyword}%`;
    params.push(pattern, pattern, pattern);
  }

  if (input.status) {
    where.push("u.status = ?");
    params.push(input.status);
  }

  if (input.role) {
    where.push("u.role = ?");
    params.push(input.role);
  }

  if (input.groupId) {
    if (input.groupId === "__none") {
      where.push("u.group_id IS NULL");
    } else {
      where.push("u.group_id = ?");
      params.push(input.groupId);
    }
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const database = getDb();
  const totalRow = castRow<{ count: number }>(
    database
      .prepare(
        `
        SELECT COUNT(*) AS count
        FROM users u
        LEFT JOIN user_groups ug ON ug.id = u.group_id
        ${whereSql}
      `,
      )
      .get(...params),
  );
  const total = totalRow?.count ?? 0;
  const offset = (page - 1) * pageSize;
  const users = castRows<UserRow>(
    database
      .prepare(
        `
        SELECT u.*
        FROM users u
        LEFT JOIN user_groups ug ON ug.id = u.group_id
        ${whereSql}
        ORDER BY ${orderBy} ${direction}, u.id ASC
        LIMIT ? OFFSET ?
      `,
      )
      .all(...params, pageSize, offset),
  );
  const summaryRow = castRow<AdminUserListSummary>(
    database
      .prepare(
        `
        SELECT
          COUNT(*) AS total,
          SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) AS active,
          SUM(CASE WHEN status = 'disabled' THEN 1 ELSE 0 END) AS disabled,
          SUM(CASE WHEN role = 'admin' THEN 1 ELSE 0 END) AS admin,
          SUM(CASE WHEN role = 'member' THEN 1 ELSE 0 END) AS member
        FROM users
      `,
      )
      .get(),
  );

  return {
    users,
    pagination: {
      page,
      pageSize,
      total,
      totalPages: Math.max(1, Math.ceil(total / pageSize)),
    },
    summary: {
      total: summaryRow?.total ?? 0,
      active: summaryRow?.active ?? 0,
      disabled: summaryRow?.disabled ?? 0,
      admin: summaryRow?.admin ?? 0,
      member: summaryRow?.member ?? 0,
    },
  };
}

export function updateUser(id: string, input: UpdateUserInput): UserRow {
  const existing = getUserById(id);
  if (!existing) {
    throw new Error("用户不存在");
  }

  const role = input.role ?? existing.role;
  const status = input.status ?? existing.status;
  const isActiveAdmin = (user: Pick<UserRow, "role" | "status">): boolean => user.role === "admin" && user.status === "active";
  // 重新启用的管理员与新管理员一样要重新计时：禁用期间他的密码可能已经泄露
  const adminSince = role !== "admin" ? null : isActiveAdmin({ role, status }) && !isActiveAdmin(existing) ? nowIso() : existing.admin_since;
  atomic((database) => {
    database
      .prepare("UPDATE users SET name = ?, role = ?, admin_since = ?, status = ?, group_id = ?, monthly_quota = ?, updated_at = ? WHERE id = ?")
      .run(
        input.name ?? existing.name,
        role,
        adminSince,
        status,
        input.groupId === undefined ? existing.group_id : input.groupId,
        input.monthlyQuota === undefined ? existing.monthly_quota : input.monthlyQuota,
        nowIso(),
        id,
      );
    // 禁用、升级和降级都要重新登录：旧的登录可能在别人手里，不能随着重新启用或提升直接变成管理员的登录
    if ((status === "disabled" && existing.status !== "disabled") || existing.role !== role) {
      database.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
    }
  });

  const updated = getUserById(id);
  if (!updated) {
    throw new Error("用户更新失败");
  }
  return updated;
}

/** 重设密码并让该账号的所有登录失效 */
export function setUserPassword(id: string, passwordHash: string): void {
  atomic((database) => {
    database.prepare("UPDATE users SET password_hash = ?, updated_at = ? WHERE id = ?").run(passwordHash, nowIso(), id);
    database.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
  });
}

export function countAdmins(exceptUserId?: string): number {
  if (exceptUserId) {
    const row = castRow<{ count: number }>(
      getDb()
        .prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND status = 'active' AND id != ?")
        .get(exceptUserId),
    );
    return row?.count ?? 0;
  }

  const row = castRow<{ count: number }>(
    getDb().prepare("SELECT COUNT(*) AS count FROM users WHERE role = 'admin' AND status = 'active'").get(),
  );
  return row?.count ?? 0;
}

export function deleteUser(id: string): UserRow {
  const existing = getUserById(id);
  if (!existing) {
    throw new Error("用户不存在");
  }

  atomic((database) => {
    database.prepare("DELETE FROM sessions WHERE user_id = ?").run(id);
    database.prepare("DELETE FROM users WHERE id = ?").run(id);
  });

  return existing;
}

export function createSession(input: { userId: string; tokenHash: string; expiresAt: string }): SessionRow {
  const id = createId("sess");
  const createdAt = nowIso();
  getDb()
    .prepare("INSERT INTO sessions (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(id, input.userId, input.tokenHash, input.expiresAt, createdAt);

  const session = castRow<SessionRow>(getDb().prepare("SELECT * FROM sessions WHERE id = ? LIMIT 1").get(id));
  if (!session) {
    throw new Error("会话创建失败");
  }
  return session;
}

export function getSessionByTokenHash(tokenHash: string): SessionRow | null {
  return castRow<SessionRow>(
    getDb()
      .prepare("SELECT * FROM sessions WHERE token_hash = ? AND expires_at > ? LIMIT 1")
      .get(tokenHash, nowIso()),
  );
}

/** 确认密码之前先占用一次机会，返回占用后的次数；次数已经用完，或会话已经不在时返回 null */
export function reserveConfirmAttempt(tokenHash: string, max: number): number | null {
  const row = getDb()
    .prepare("UPDATE sessions SET confirm_failures = confirm_failures + 1 WHERE token_hash = ? AND confirm_failures < ? RETURNING confirm_failures AS used")
    .get(tokenHash, max);
  return row ? Number(row.used) : null;
}

/** 退还若干次机会。密码正确时退还到这一次为止的全部，其他仍在校验的请求不受影响 */
export function refundConfirmAttempts(tokenHash: string, count: number): void {
  getDb().prepare("UPDATE sessions SET confirm_failures = MAX(0, confirm_failures - ?) WHERE token_hash = ?").run(count, tokenHash);
}

/** 返回这个会话之前是否存在 */
export function deleteSessionByTokenHash(tokenHash: string): boolean {
  return Number(getDb().prepare("DELETE FROM sessions WHERE token_hash = ?").run(tokenHash).changes) > 0;
}

/** 删除该账号除 keepTokenHash 以外的会话，返回数量 */
export function deleteOtherSessions(userId: string, keepTokenHash: string): number {
  return Number(getDb().prepare("DELETE FROM sessions WHERE user_id = ? AND token_hash <> ?").run(userId, keepTokenHash).changes);
}

export function deleteExpiredSessions(): number {
  return Number(getDb().prepare("DELETE FROM sessions WHERE expires_at <= ?").run(nowIso()).changes);
}

export function monthStartIso(date = new Date()): string {
  const start = new Date(date);
  start.setDate(1);
  start.setHours(0, 0, 0, 0);
  return start.toISOString();
}

export function getUserFunds(userId: string): UserFunds {
  return readFunds(getDb(), userId);
}

export function adjustUserBalance(input: { userId: string; amount: number; note: string; actorId: string }): UserFunds {
  return atomic((database) => {
    adjustBalance(database, input);
    return readFunds(database, input.userId);
  });
}

export function recordMonthlyCreditResets(): void {
  atomic(recordMonthlyResets);
}

export function getCreditSettings(): CreditSettings & PriceSettings {
  const positive = (key: "usd_cny_rate" | "price_markup", fallback: number): number => {
    const value = Number(getAppSetting(key));
    return Number.isFinite(value) && value > 0 ? value : fallback;
  };
  return {
    creditUnit: getAppSetting("credit_unit") || "积分",
    creditShowYuan: getAppSetting("credit_show_yuan") !== "false",
    usdCnyRate: positive("usd_cny_rate", defaultUsdCnyRate),
    priceMarkup: positive("price_markup", defaultPriceMarkup),
  };
}

export function getRechargeSettings(): RechargeSettings {
  return parseRechargeSettings(getAppSetting("recharge_settings"), getAppSetting("recharge_merchant_key"));
}

/** 自助充值已开启且配置完整 */
export function isRechargeEnabled(): boolean {
  return isRechargeOpen(getRechargeSettings(), appConfig.appBaseUrl);
}

export function getRedeemSettings(): RedeemSettings {
  return parseRedeemSettings(getAppSetting("redeem_settings"));
}

export function getMailSettings(): MailSettings {
  return parseMailSettings(getAppSetting("mail_settings"), getAppSetting("mail_smtp_password"));
}

/** 注册需要邮箱验证码。创建第一个账号（管理员）时从不需要：那时还没有人能配置发信 */
export function isEmailCodeRequired(): boolean {
  return getMailSettings().codeRequired && countUsers() > 0;
}

/** 用户可以自己增加积分：在线支付或兑换卡密，两者独立开关 */
export function isTopupAvailable(): boolean {
  return isRechargeEnabled() || getRedeemSettings().enabled;
}

export interface ListCreditEntriesInput {
  userId?: string | null;
  query?: string | null;
  type?: CreditEntryType | null;
  page: number;
  pageSize: number;
}

interface CreditEntryRow {
  id: string;
  user_id: string;
  task_id: string | null;
  type: CreditEntryType;
  allowance_delta: number;
  balance_delta: number;
  balance_after: number;
  note: string;
  created_at: string;
  recharge_order_no: string | null;
  redeem_code_id: string | null;
  user_name: string | null;
  user_email: string | null;
  actor_name: string | null;
  model_id: string | null;
  model_name: string | null;
  images: number | null;
  task_quoted: number | null;
  task_charged: number | null;
  credits_per_usd: number | null;
  upstream_cost_usd: number | null;
}

export function listCreditEntries(input: ListCreditEntriesInput): { entries: PublicCreditEntry[]; total: number } {
  const where: string[] = [];
  const params: Array<string | number> = [];
  if (input.userId) {
    where.push("l.user_id = ?");
    params.push(input.userId);
  }
  if (input.type) {
    where.push("l.type = ?");
    params.push(input.type);
  }
  if (input.query) {
    where.push("(u.email LIKE ? OR u.name LIKE ? OR l.note LIKE ?)");
    params.push(...Array.from({ length: 3 }, () => `%${input.query}%`));
  }
  const from = `
    FROM credit_ledger l
    LEFT JOIN users u ON u.id = l.user_id
    LEFT JOIN users a ON a.id = l.actor_user_id
    LEFT JOIN generation_tasks t ON t.id = l.task_id
    LEFT JOIN task_finance f ON f.task_id = l.task_id
    ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
  `;
  const total = castRow<{ count: number }>(getDb().prepare(`SELECT COUNT(*) AS count ${from}`).get(...params));
  const rows = castRows<CreditEntryRow>(
    getDb()
      .prepare(
        `
        SELECT l.*, u.name AS user_name, u.email AS user_email, a.name AS actor_name,
          f.model_id, f.model_name, COALESCE(t.image_count, t.quantity, f.images) AS images,
          f.credits_quoted AS task_quoted, f.credits_charged AS task_charged, f.credits_per_usd, f.upstream_cost_usd
        ${from}
        ORDER BY l.created_at DESC, l.rowid DESC
        LIMIT ? OFFSET ?
      `,
      )
      .all(...params, input.pageSize, (input.page - 1) * input.pageSize),
  );
  return {
    total: total?.count ?? 0,
    entries: rows.map((row) => ({
      id: row.id,
      type: row.type,
      credits: row.allowance_delta + row.balance_delta,
      allowanceDelta: row.allowance_delta,
      balanceDelta: row.balance_delta,
      balanceAfter: row.balance_after,
      note: row.note,
      taskId: row.task_id,
      rechargeOrderNo: row.recharge_order_no,
      redeemCodeId: row.redeem_code_id,
      modelName: getCatalogModelLabel(row.model_id) ?? row.model_name,
      images: row.images,
      taskQuoted: row.task_quoted,
      taskCharged: row.task_charged,
      usagePriced: row.credits_per_usd !== null,
      upstreamCostUsd: row.upstream_cost_usd,
      createdAt: row.created_at,
      userId: row.user_id,
      userName: row.user_name,
      userEmail: row.user_email,
      actorName: row.actor_name,
    })),
  };
}

export function countActiveTasks(userId: string): number {
  const row = castRow<{ count: number }>(
    getDb()
      .prepare("SELECT COUNT(*) AS count FROM generation_tasks WHERE user_id = ? AND status IN ('queued', 'processing')")
      .get(userId),
  );
  return row?.count ?? 0;
}

export function getAppSetting(key: AppSettingKey): string | null {
  const row = castRow<{ value: string }>(
    getDb().prepare("SELECT value FROM app_settings WHERE key = ? LIMIT 1").get(key),
  );
  return row?.value ?? null;
}

export function setAppSetting(key: AppSettingKey, value: string): void {
  getDb()
    .prepare(
      `
      INSERT INTO app_settings (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET
        value = excluded.value,
        updated_at = excluded.updated_at
    `,
    )
    .run(key, value, nowIso());
}

/** 返回之前有没有保存过 */
export function deleteAppSetting(key: AppSettingKey): boolean {
  return getDb().prepare("DELETE FROM app_settings WHERE key = ?").run(key).changes > 0;
}

export function createOpenAIOAuthSession(input: {
  state: string;
  codeVerifier: string;
  redirectUri: string;
  clientId: string;
  expiresAt: string;
}): OpenAIOAuthSessionRow {
  const id = createId("oaise");
  const createdAt = nowIso();
  getDb()
    .prepare(
      `
      INSERT INTO openai_oauth_sessions (id, state, code_verifier, redirect_uri, client_id, expires_at, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
    )
    .run(id, input.state, input.codeVerifier, input.redirectUri, input.clientId, input.expiresAt, createdAt);
  const session = getOpenAIOAuthSession(id);
  if (!session) {
    throw new Error("OpenAI OAuth 会话创建失败");
  }
  return session;
}

export function getOpenAIOAuthSession(id: string): OpenAIOAuthSessionRow | null {
  return castRow<OpenAIOAuthSessionRow>(
    getDb()
      .prepare("SELECT * FROM openai_oauth_sessions WHERE id = ? AND expires_at > ? LIMIT 1")
      .get(id, nowIso()),
  );
}

export function getOpenAIOAuthSessionByState(state: string): OpenAIOAuthSessionRow | null {
  return castRow<OpenAIOAuthSessionRow>(
    getDb()
      .prepare("SELECT * FROM openai_oauth_sessions WHERE state = ? AND expires_at > ? LIMIT 1")
      .get(state, nowIso()),
  );
}

export function deleteOpenAIOAuthSession(id: string): void {
  getDb().prepare("DELETE FROM openai_oauth_sessions WHERE id = ?").run(id);
}

export function deleteExpiredOpenAIOAuthSessions(): void {
  getDb().prepare("DELETE FROM openai_oauth_sessions WHERE expires_at <= ?").run(nowIso());
}

export function listOpenAIOAuthAccounts(): OpenAIOAuthAccountRow[] {
  return castRows<OpenAIOAuthAccountRow>(
    getDb().prepare("SELECT * FROM openai_oauth_accounts ORDER BY updated_at DESC LIMIT 50").all(),
  );
}

export function getOpenAIOAuthAccount(id: string): OpenAIOAuthAccountRow | null {
  return castRow<OpenAIOAuthAccountRow>(
    getDb().prepare("SELECT * FROM openai_oauth_accounts WHERE id = ? LIMIT 1").get(id),
  );
}

export function getUsableOpenAIOAuthAccount(): OpenAIOAuthAccountRow | null {
  return castRow<OpenAIOAuthAccountRow>(
    getDb()
      .prepare("SELECT * FROM openai_oauth_accounts WHERE status = 'active' ORDER BY updated_at DESC LIMIT 1")
      .get(),
  );
}

export function upsertOpenAIOAuthAccount(input: {
  email: string | null;
  accountId: string | null;
  userId: string | null;
  organizationId: string | null;
  planType: string | null;
  clientId: string;
  accessTokenCiphertext: string;
  refreshTokenCiphertext: string;
  expiresAt: string;
}): OpenAIOAuthAccountRow {
  const existing = input.accountId
    ? castRow<{ id: string }>(
        getDb().prepare("SELECT id FROM openai_oauth_accounts WHERE account_id = ? LIMIT 1").get(input.accountId),
      )
    : null;
  const id = existing?.id ?? createId("oaia");
  const now = nowIso();
  getDb()
    .prepare(
      `
      INSERT INTO openai_oauth_accounts (
        id, email, account_id, user_id, organization_id, plan_type, client_id,
        access_token_ciphertext, refresh_token_ciphertext, expires_at, status, last_error, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        email = excluded.email,
        account_id = excluded.account_id,
        user_id = excluded.user_id,
        organization_id = excluded.organization_id,
        plan_type = excluded.plan_type,
        client_id = excluded.client_id,
        access_token_ciphertext = excluded.access_token_ciphertext,
        refresh_token_ciphertext = excluded.refresh_token_ciphertext,
        expires_at = excluded.expires_at,
        status = 'active',
        last_error = NULL,
        updated_at = excluded.updated_at
    `,
    )
    .run(
      id,
      input.email,
      input.accountId,
      input.userId,
      input.organizationId,
      input.planType,
      input.clientId,
      input.accessTokenCiphertext,
      input.refreshTokenCiphertext,
      input.expiresAt,
      now,
      now,
    );

  const account = getOpenAIOAuthAccount(id);
  if (!account) {
    throw new Error("OpenAI OAuth 账号保存失败");
  }
  return account;
}

export function updateOpenAIOAuthAccountTokens(
  id: string,
  input: {
    accessTokenCiphertext: string;
    refreshTokenCiphertext: string;
    expiresAt: string;
    email?: string | null;
    accountId?: string | null;
    userId?: string | null;
    organizationId?: string | null;
    planType?: string | null;
  },
): void {
  getDb()
    .prepare(
      `
      UPDATE openai_oauth_accounts
      SET access_token_ciphertext = ?, refresh_token_ciphertext = ?, expires_at = ?,
        email = COALESCE(?, email), account_id = COALESCE(?, account_id), user_id = COALESCE(?, user_id),
        organization_id = COALESCE(?, organization_id), plan_type = COALESCE(?, plan_type),
        status = 'active', last_error = NULL, updated_at = ?
      WHERE id = ?
    `,
    )
    .run(
      input.accessTokenCiphertext,
      input.refreshTokenCiphertext,
      input.expiresAt,
      input.email ?? null,
      input.accountId ?? null,
      input.userId ?? null,
      input.organizationId ?? null,
      input.planType ?? null,
      nowIso(),
      id,
    );
}

export function updateOpenAIOAuthAccountStatus(
  id: string,
  status: OpenAIOAuthAccountStatus,
  lastError: string | null,
): void {
  getDb()
    .prepare("UPDATE openai_oauth_accounts SET status = ?, last_error = ?, updated_at = ? WHERE id = ?")
    .run(status, lastError?.slice(0, 500) ?? null, nowIso(), id);
}

export function toPublicOpenAIOAuthAccount(row: OpenAIOAuthAccountRow): PublicOpenAIOAuthAccount {
  return {
    id: row.id,
    email: row.email,
    accountId: row.account_id,
    userId: row.user_id,
    organizationId: row.organization_id,
    planType: row.plan_type,
    clientId: row.client_id,
    expiresAt: row.expires_at,
    status: row.status,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function normalizeProviderChannel(value: unknown, fallbackIndex: number): ImageProviderChannel | null {
  if (!value || typeof value !== "object") {
    return null;
  }
  const record = value as Partial<ImageProviderChannel>;
  const baseUrl = typeof record.baseUrl === "string" ? record.baseUrl.trim().replace(/\/+$/, "") : "";
  const apiKey = typeof record.apiKey === "string" ? record.apiKey.trim() : "";
  const model = typeof record.model === "string" ? record.model.trim() : "";
  if (!baseUrl || !apiKey) {
    return null;
  }

  const now = nowIso();
  const priority = Number(record.priority);
  return {
    id: typeof record.id === "string" && record.id.trim() ? record.id.trim() : createId("chn"),
    name:
      typeof record.name === "string" && record.name.trim()
        ? record.name.trim().slice(0, 60)
        : `模型渠道 ${fallbackIndex + 1}`,
    enabled: record.enabled !== false,
    priority: Number.isFinite(priority) ? Math.max(1, Math.floor(priority)) : fallbackIndex + 1,
    baseUrl,
    model,
    apiKey,
    createdAt: typeof record.createdAt === "string" && record.createdAt ? record.createdAt : now,
    updatedAt: typeof record.updatedAt === "string" && record.updatedAt ? record.updatedAt : now,
  };
}

const legacyChannelId = "legacy_sub2api";
const legacyChannelName = "默认 API Key 渠道";

/**
 * 由部署环境变量（IMAGE_API_BASE_URL + IMAGE_API_KEY）提供的内置渠道。
 * 地址和密钥始终取自环境变量，数据库只保存名称、启用状态和优先级。
 * 使用新的 id：旧版的 legacy_sub2api 可能已被改成指向别处的普通渠道，必须保留原 id。
 */
export const builtinChannelId = "builtin_env";

interface BuiltinChannelOverrides {
  name?: string;
  enabled?: boolean;
  priority?: number;
  /** 旧版渠道自带的模型名，仅用于首次迁移模型目录 */
  model?: string;
}

export function hasBuiltinChannel(): boolean {
  return Boolean(appConfig.imageApiBaseUrl && appConfig.imageApiKey);
}

function legacyChannelModel(): string {
  return getAppSetting("image_model") || (appConfig.imageModelConfigured ? appConfig.imageModel : "");
}

function comparableUrl(value: string): string {
  const trimmed = value.trim().replace(/\/+$/, "");
  try {
    return new URL(trimmed).href.replace(/\/+$/, "");
  } catch {
    return trimmed;
  }
}

function pointsAtBuiltin(channel: { baseUrl: string }): boolean {
  return comparableUrl(channel.baseUrl) === comparableUrl(appConfig.imageApiBaseUrl);
}

/**
 * 旧数据里的某个渠道其实就是环境变量提供的渠道。
 * 其他 id 但密钥不同的同地址渠道不算：可能是管理员特意配置的第二个密钥，宁可保留。
 */
function isBuiltinDuplicate(channel: ImageProviderChannel): boolean {
  return pointsAtBuiltin(channel) && (channel.id === legacyChannelId || channel.apiKey === appConfig.imageApiKey);
}

function readBuiltinOverrides(): BuiltinChannelOverrides {
  try {
    return (JSON.parse(getAppSetting("builtin_channel") ?? "{}") as BuiltinChannelOverrides | null) ?? {};
  } catch {
    return {};
  }
}

function builtinChannel(saved: ImageProviderChannel[]): ImageProviderChannel {
  const overrides = readBuiltinOverrides();
  const epoch = new Date(0).toISOString();
  return {
    id: builtinChannelId,
    builtin: true,
    name: overrides.name || "聚合网关",
    enabled: overrides.enabled ?? true,
    // 从未设置过时排在已有渠道之后，不改变它们原来的调用顺序。
    priority: overrides.priority ?? Math.max(0, ...saved.map((channel) => channel.priority)) + 1,
    baseUrl: appConfig.imageApiBaseUrl.replace(/\/+$/, ""),
    model: overrides.model ?? legacyChannelModel(),
    apiKey: appConfig.imageApiKey,
    createdAt: epoch,
    updatedAt: epoch,
  };
}

function sortChannels(channels: ImageProviderChannel[]): ImageProviderChannel[] {
  return channels.sort((left, right) => left.priority - right.priority || left.createdAt.localeCompare(right.createdAt));
}

/** 管理员保存过的渠道列表；null 表示从未保存过（或数据损坏） */
function readSavedChannels(): ImageProviderChannel[] | null {
  try {
    const parsed = JSON.parse(getAppSetting("image_provider_channels") ?? "null") as unknown;
    return Array.isArray(parsed)
      ? parsed
          .map((item, index) => normalizeProviderChannel(item, index))
          .filter((channel): channel is ImageProviderChannel => channel !== null)
      : null;
  } catch {
    return null;
  }
}

function rebindModelsToBuiltin(channelIds: string[]): void {
  const rows = castRows<{ id: string; channels_json: string }>(
    getDb().prepare("SELECT id, channels_json FROM image_models").all(),
  );
  for (const row of rows) {
    let bindings: Array<{ channelId: string }>;
    try {
      bindings = JSON.parse(row.channels_json) as Array<{ channelId: string }>;
    } catch {
      continue;
    }
    if (!Array.isArray(bindings) || !bindings.some((binding) => channelIds.includes(binding.channelId))) {
      continue;
    }
    const seen = new Set<string>();
    const next = bindings
      .map((binding) => (channelIds.includes(binding.channelId) ? { ...binding, channelId: builtinChannelId } : binding))
      .filter((binding) => !seen.has(binding.channelId) && seen.add(binding.channelId));
    getDb().prepare("UPDATE image_models SET channels_json = ? WHERE id = ?").run(JSON.stringify(next), row.id);
  }
  const placeholders = channelIds.map(() => "?").join(", ");
  getDb()
    .prepare(`UPDATE image_models SET gateway_channel_id = ? WHERE gateway_channel_id IN (${placeholders})`)
    .run(builtinChannelId, ...channelIds);
}

function bindUnboundModels(channelIds: string[]): void {
  getDb()
    .prepare("UPDATE image_models SET channels_json = ? WHERE channels_json = '[]'")
    .run(JSON.stringify(channelIds.map((channelId) => ({ channelId, upstreamModel: null }))));
}

/** 内置渠道存在，但既没有吸收过旧条目、也没有被管理员保存过 */
export function isBuiltinChannelUntouched(): boolean {
  return hasBuiltinChannel() && getAppSetting("builtin_channel") === null;
}

/**
 * 把旧数据中与内置渠道重复的条目并入内置渠道，并把模型绑定改到内置渠道的 id。
 * 必须落库而不是每次读取时推断：否则以后更换环境变量里的地址，旧条目会重新冒出来。
 */
function absorbBuiltinDuplicates(): void {
  const database = getDb();
  database.exec("SAVEPOINT absorb_builtin_channel"); // 调用方可能已在事务中
  try {
    // 先用一次空写取得写锁，再读取状态，避免与另一个进程同时迁移。
    database.exec("UPDATE app_settings SET value = value WHERE 0");
    const firstRun = getAppSetting("builtin_channel_migrated") === null;
    setAppSetting("builtin_channel_migrated", "true");
    let saved = readSavedChannels();
    if (!saved) {
      // 更早的版本把单个渠道存在独立设置里；指向别处时要作为普通渠道保留下来。
      const apiKey = getAppSetting("sub2api_api_key");
      const baseUrl = getAppSetting("sub2api_base_url");
      const legacy = apiKey && baseUrl ? singleProviderChannelFromLegacySettings() : null;
      saved = legacy && !pointsAtBuiltin(legacy) ? [legacy] : [];
    }
    const duplicates = saved.filter(isBuiltinDuplicate);
    const remaining = saved.filter((channel) => !duplicates.includes(channel));
    const [first] = sortChannels([...duplicates]);
    if (first && !getAppSetting("builtin_channel")) {
      const overrides: BuiltinChannelOverrides = {
        name: first.name === legacyChannelName ? undefined : first.name,
        enabled: first.enabled,
        priority: first.priority,
        model: first.model,
      };
      setAppSetting("builtin_channel", JSON.stringify(overrides));
    }
    setAppSetting("image_provider_channels", JSON.stringify(remaining));
    // 没有保存过列表时，legacy_sub2api 指的就是环境变量渠道。
    const legacySurvives = remaining.some((channel) => channel.id === legacyChannelId);
    rebindModelsToBuiltin([...duplicates.map((channel) => channel.id), ...(legacySurvives ? [] : [legacyChannelId])]);
    if (firstRun && duplicates.length === 0 && remaining.length > 0) {
      // 内置渠道是新出现的：导入时的“任意渠道”只包含当时已有的渠道，把这个含义固定下来。
      bindUnboundModels(remaining.map((channel) => channel.id));
    }
    database.exec("RELEASE absorb_builtin_channel");
  } catch (error) {
    database.exec("ROLLBACK TO absorb_builtin_channel; RELEASE absorb_builtin_channel");
    throw error;
  }
}

function singleProviderChannelFromLegacySettings(): ImageProviderChannel | null {
  const apiKey = getAppSetting("sub2api_api_key") || appConfig.imageApiKey;
  const baseUrl = getAppSetting("sub2api_base_url") || appConfig.imageApiBaseUrl;
  const model = legacyChannelModel();
  if (!apiKey || !baseUrl) {
    return null;
  }
  const createdAt = nowIso();
  return {
    id: legacyChannelId,
    name: legacyChannelName,
    enabled: true,
    priority: 1,
    baseUrl: baseUrl.replace(/\/+$/, ""),
    model,
    apiKey,
    createdAt,
    updatedAt: createdAt,
  };
}

/** 还没有保存过渠道列表的旧部署，渠道来自单独的地址和密钥设置：只改地址时也必须重新填写密钥 */
export function assertLegacyChannelKey(baseUrl: string): void {
  if (hasBuiltinChannel() || readSavedChannels()) {
    return; // 这两项设置已经不再使用
  }
  const apiKey = getAppSetting("sub2api_api_key") || appConfig.imageApiKey;
  const current = getAppSetting("sub2api_base_url") || appConfig.imageApiBaseUrl;
  if (apiKey && comparableUrl(baseUrl) !== comparableUrl(current)) {
    throw Object.assign(new Error("修改 Base URL 时需要重新填写 API Key"), { status: 400 });
  }
}

export function getImageProviderChannels(): ImageProviderChannel[] {
  if (hasBuiltinChannel()) {
    if (!getAppSetting("builtin_channel_migrated") || readSavedChannels()?.some(isBuiltinDuplicate)) {
      absorbBuiltinDuplicates();
    }
    const saved = readSavedChannels() ?? [];
    return sortChannels([builtinChannel(saved), ...saved]);
  }

  const saved = readSavedChannels();
  if (saved) {
    return sortChannels(saved);
  }
  const legacy = singleProviderChannelFromLegacySettings();
  return legacy ? [legacy] : [];
}

export function toPublicImageProviderChannel(channel: ImageProviderChannel): PublicImageProviderChannel {
  return {
    id: channel.id,
    name: channel.name,
    enabled: channel.enabled,
    priority: channel.priority,
    baseUrl: channel.baseUrl,
    model: channel.model,
    builtin: channel.builtin === true,
    apiKeyConfigured: channel.apiKey.length > 0,
    createdAt: channel.createdAt,
    updatedAt: channel.updatedAt,
  };
}

export function saveImageProviderChannels(
  input: Array<{
    id?: string;
    name: string;
    enabled: boolean;
    priority: number;
    baseUrl: string;
    model?: string;
    apiKey?: string | null;
  }>,
): ImageProviderChannel[] {
  const existingById = new Map(getImageProviderChannels().map((channel) => [channel.id, channel]));
  const builtinInput = input.find((item) => item.id?.trim() === builtinChannelId);
  if (builtinInput && !hasBuiltinChannel()) {
    throw new Error("内置渠道已不再由部署配置提供，请刷新页面后重试");
  }

  const now = nowIso();
  const channels = input
    .filter((item) => item !== builtinInput)
    .map((item, index) => {
      const id = item.id?.trim() || createId("chn");
      const existing = existingById.get(id);
      const baseUrl = item.baseUrl.trim();
      const apiKey = item.apiKey?.trim() || existing?.apiKey || "";
      if (!baseUrl) {
        throw new Error(`渠道「${item.name}」缺少 Base URL`);
      }
      if (!/^https?:\/\/[^/\s]+/i.test(baseUrl) || !URL.canParse(baseUrl)) {
        throw new Error(`渠道「${item.name}」的 Base URL 格式不正确，应以 http:// 或 https:// 开头`);
      }
      if (!apiKey) {
        throw new Error(`渠道「${item.name}」缺少 API Key`);
      }
      // 否则改一下地址再同步模型，就能让服务器把只写不读的密钥发到别处
      if (existing && !item.apiKey?.trim() && comparableUrl(baseUrl) !== comparableUrl(existing.baseUrl)) {
        throw new Error(`修改渠道「${item.name}」的 Base URL 时需要重新填写 API Key`);
      }
      const channel = normalizeProviderChannel(
        { ...item, id, baseUrl, apiKey, createdAt: existing?.createdAt ?? now, updatedAt: now },
        index,
      );
      if (channel && hasBuiltinChannel() && pointsAtBuiltin(channel) && apiKey === appConfig.imageApiKey) {
        throw new Error(`渠道「${item.name}」与内置渠道重复，无需再次添加`);
      }
      return channel;
    })
    .filter((channel): channel is ImageProviderChannel => channel !== null);

  let builtin: ImageProviderChannel | null = null;
  if (hasBuiltinChannel()) {
    const current = builtinChannel(channels);
    builtin = builtinInput
      ? { ...current, name: builtinInput.name, enabled: builtinInput.enabled, priority: builtinInput.priority }
      : current;
  }
  const all = sortChannels(builtin ? [builtin, ...channels] : channels);
  if (all.length === 0) {
    throw new Error("至少需要保留一个可用模型渠道");
  }
  if (!all.some((channel) => channel.enabled)) {
    throw new Error("至少需要启用一个模型渠道");
  }

  setAppSetting("image_provider_channels", JSON.stringify(sortChannels(channels)));
  const firstEnabled = all.find((channel) => channel.enabled) ?? all[0];
  if (firstEnabled.model) {
    setAppSetting("image_model", firstEnabled.model);
  }
  if (builtin) {
    const { name, enabled, priority, model } = builtin;
    setAppSetting("builtin_channel", JSON.stringify({ name, enabled, priority, model }));
  } else {
    setAppSetting("sub2api_base_url", firstEnabled.baseUrl);
    setAppSetting("sub2api_api_key", firstEnabled.apiKey);
  }
  return all;
}

function defaultCatalogModelName(): string | null {
  const row = castRow<{ api_model: string }>(
    getDb()
      .prepare("SELECT api_model FROM image_models WHERE enabled = 1 ORDER BY is_default DESC, sort_order ASC LIMIT 1")
      .get(),
  );
  return row?.api_model ?? null;
}

function toLabelledModel(row: ImageModelRow) {
  let channels: ImageModelChannelBinding[] = [];
  try {
    channels = JSON.parse(row.channels_json) as ImageModelChannelBinding[];
  } catch {
    // 按未绑定处理
  }
  return {
    id: row.id,
    apiModel: row.api_model,
    displayName: row.display_name,
    vendor: row.vendor,
    sourceLabel: row.source_label,
    channels,
  };
}

/** 目录模型的当前展示名称；模型已删除或所绑定渠道都已移除时返回 null，由调用方使用任务里的快照 */
export function getCatalogModelLabel(modelId: string | null | undefined): string | null {
  if (!modelId) {
    return null;
  }
  const sameNamed = castRows<ImageModelRow>(
    getDb()
      .prepare("SELECT * FROM image_models WHERE display_name = (SELECT display_name FROM image_models WHERE id = ?)")
      .all(modelId),
  ).map(toLabelledModel);
  const model = sameNamed.find((item) => item.id === modelId);
  if (!model) {
    return null;
  }
  const channels = getImageProviderChannels();
  const orphaned =
    !model.sourceLabel &&
    model.channels.length > 0 &&
    !model.channels.some((binding) => channels.some((channel) => channel.id === binding.channelId));
  return orphaned ? null : modelLabel(model, sameNamed, channels);
}

export function getRuntimeImageSettings(): {
  imageProvider: ImageProvider;
  sub2apiApiKey: string;
  sub2apiBaseUrl: string;
  openaiOAuthProxyUrl: string;
  imageModel: string;
  imageConcurrency: number;
  imageProviderChannels: ImageProviderChannel[];
} {
  const provider = getAppSetting("image_provider");
  const imageProvider = provider === "openai_oauth" ? "openai_oauth" : "sub2api";
  const channels = getImageProviderChannels();
  const firstEnabledChannel = channels.find((channel) => channel.enabled) ?? channels[0] ?? null;
  return {
    imageProvider,
    sub2apiApiKey: firstEnabledChannel?.apiKey ?? getAppSetting("sub2api_api_key") ?? appConfig.imageApiKey,
    sub2apiBaseUrl: firstEnabledChannel?.baseUrl ?? getAppSetting("sub2api_base_url") ?? appConfig.imageApiBaseUrl,
    openaiOAuthProxyUrl: normalizeProxyUrl(getAppSetting("openai_oauth_proxy_url")),
    imageModel: defaultCatalogModelName() || firstEnabledChannel?.model || getAppSetting("image_model") || appConfig.imageModel,
    imageConcurrency: normalizeImageConcurrency(getAppSetting("image_concurrency") ?? 2, 2),
    imageProviderChannels: channels,
  };
}

export function getImageConcurrencySetting(): number {
  return getRuntimeImageSettings().imageConcurrency;
}

export function getPromptOptimizerSettings(): {
  enabled: boolean;
  model: string;
} {
  return {
    enabled: getAppSetting("prompt_optimizer_enabled") !== "false",
    model: getAppSetting("prompt_optimizer_model") || appConfig.promptOptimizerModel,
  };
}

export function getImageRetentionDaysSetting(): number {
  const value = Number(getAppSetting("image_retention_days") ?? 0);
  if (!Number.isFinite(value)) {
    return 0;
  }
  return Math.min(Math.max(Math.floor(value), 0), 3650);
}

export function getImageTimeoutStreak(): number {
  const value = Number(getAppSetting("image_timeout_streak") ?? 0);
  return Number.isFinite(value) ? Math.max(0, Math.floor(value)) : 0;
}

export function resetImageTimeoutStreak(): void {
  if (getImageTimeoutStreak() !== 0) {
    setAppSetting("image_timeout_streak", "0");
  }
}

export function recordImageTimeoutFailure(): {
  timeoutStreak: number;
  degraded: boolean;
  previousConcurrency: number;
} {
  const timeoutStreak = getImageTimeoutStreak() + 1;
  const previousConcurrency = getImageConcurrencySetting();
  setAppSetting("image_timeout_streak", String(timeoutStreak));

  if (timeoutStreak >= 2 && previousConcurrency > 1) {
    setAppSetting("image_concurrency", "1");
    setAppSetting("image_auto_degraded_at", nowIso());
    return { timeoutStreak, degraded: true, previousConcurrency };
  }

  return { timeoutStreak, degraded: false, previousConcurrency };
}

export function isBootstrapTokenRequired(): boolean {
  return appConfig.adminBootstrapToken !== "" && countUsers() === 0;
}

export function getPublicSiteSettings(): {
  siteTitle: string;
  siteSubtitle: string;
  registrationEnabled: boolean;
  bootstrapTokenRequired: boolean;
  creditUnit: string;
  creditShowYuan: boolean;
  rechargeEnabled: boolean;
  redeemEnabled: boolean;
  emailCodeRequired: boolean;
  siteIcon: SiteIcon;
} {
  const credits = getCreditSettings();
  const registration = getRegistrationSettings();
  return {
    siteTitle: getAppSetting("site_title") || appConfig.siteName,
    siteSubtitle: getAppSetting("site_subtitle") || "多模型图片生成工作台",
    registrationEnabled: registration.registrationEnabled || countUsers() === 0,
    bootstrapTokenRequired: isBootstrapTokenRequired(),
    creditUnit: credits.creditUnit,
    creditShowYuan: credits.creditShowYuan,
    rechargeEnabled: isRechargeEnabled(),
    redeemEnabled: getRedeemSettings().enabled,
    emailCodeRequired: isEmailCodeRequired(),
    // 每个页面都会走到这里，只读说明，不读图片内容（site_icon_data，可能有 1 MB 多）
    siteIcon: publicSiteIcon(parseSiteIcon(getAppSetting("site_icon"))),
  };
}

export function getRegistrationSettings(): {
  registrationEnabled: boolean;
  registrationDefaultGroupId: string;
} {
  const defaultGroup = getDefaultGroup();
  const configuredGroupId = getAppSetting("registration_default_group_id");
  const defaultGroupId =
    configuredGroupId && getUserGroup(configuredGroupId) ? configuredGroupId : defaultGroup.id;

  return {
    registrationEnabled: getAppSetting("registration_enabled") !== "false",
    registrationDefaultGroupId: defaultGroupId,
  };
}

export function getPublicAdminSettings(): PublicAdminSettings {
  const settings = getRuntimeImageSettings();
  const promptOptimizer = getPromptOptimizerSettings();
  const site = getPublicSiteSettings();
  const registration = getRegistrationSettings();
  return {
    imageProvider: settings.imageProvider,
    sub2apiApiKeyConfigured: settings.sub2apiApiKey.length > 0,
    sub2apiBaseUrl: settings.sub2apiBaseUrl,
    imageProviderChannels: settings.imageProviderChannels.map(toPublicImageProviderChannel),
    openaiOAuthProxyConfigured: settings.openaiOAuthProxyUrl.length > 0,
    openaiOAuthProxyDisplay: redactProxyUrl(settings.openaiOAuthProxyUrl),
    imageModel: settings.imageModel,
    imageConcurrency: settings.imageConcurrency,
    imageRetentionDays: getImageRetentionDaysSetting(),
    ...getCreditSettings(),
    promptOptimizerModel: promptOptimizer.model,
    promptOptimizerEnabled: promptOptimizer.enabled,
    siteTitle: site.siteTitle,
    siteSubtitle: site.siteSubtitle,
    registrationEnabled: registration.registrationEnabled,
    registrationDefaultGroupId: registration.registrationDefaultGroupId,
    registrationDefaultQuota: getUserGroup(registration.registrationDefaultGroupId)?.monthly_quota ?? getDefaultGroup().monthly_quota,
  };
}

function seedTemplates(database: DatabaseSync): void {
  const createdAt = nowIso();
  const statement = database.prepare(`
    INSERT OR IGNORE INTO templates (
      id, owner_user_id, name, category, description, default_prompt, default_negative_prompt,
      default_size, default_reference_strength, default_style_strength,
      source_image_id, template_variables, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const updateBuiltIn = database.prepare(`
    UPDATE templates
    SET name = ?, category = ?, description = ?, default_prompt = ?,
      default_negative_prompt = ?, default_size = ?, default_reference_strength = ?,
      default_style_strength = ?, source_image_id = ?, template_variables = ?, updated_at = ?
    WHERE id = ? AND owner_user_id IS NULL
  `);

  for (const template of builtInTemplates) {
    const variables = serializeTemplateVariables(template.templateVariables);
    statement.run(
      template.id,
      null,
      template.name,
      template.category,
      template.description,
      template.defaultPrompt,
      template.defaultNegativePrompt,
      template.defaultSize,
      template.defaultReferenceStrength,
      template.defaultStyleStrength,
      template.sourceImageId,
      variables,
      createdAt,
      createdAt,
    );
    updateBuiltIn.run(
      template.name,
      template.category,
      template.description,
      template.defaultPrompt,
      template.defaultNegativePrompt,
      template.defaultSize,
      template.defaultReferenceStrength,
      template.defaultStyleStrength,
      template.sourceImageId,
      variables,
      createdAt,
      template.id,
    );
  }
}

function serializeTemplateVariables(variables: TemplateVariableDefinition[] | undefined): string | null {
  if (!variables || variables.length === 0) {
    return null;
  }
  return JSON.stringify(variables.map((variable) => ({
    key: variable.key,
    label: variable.label,
    type: variable.type,
    required: variable.required,
    placeholder: variable.placeholder,
    defaultValue: variable.defaultValue,
    helperText: variable.helperText,
    options: variable.options,
  })));
}

function parseTemplateVariables(value: string | null): TemplateVariableDefinition[] {
  if (!value) {
    return [];
  }
  try {
    const parsed = JSON.parse(value) as TemplateVariableDefinition[];
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed
      .filter((item) => item && typeof item.key === "string" && typeof item.label === "string")
      .map((item) => ({
        key: item.key,
        label: item.label,
        type: item.type === "textarea" || item.type === "select" ? item.type : "text",
        required: Boolean(item.required),
        placeholder: typeof item.placeholder === "string" ? item.placeholder : null,
        defaultValue: typeof item.defaultValue === "string" ? item.defaultValue : null,
        helperText: typeof item.helperText === "string" ? item.helperText : null,
        options: Array.isArray(item.options)
          ? item.options
              .filter((option) => option && typeof option.label === "string" && typeof option.value === "string")
              .map((option) => ({ label: option.label, value: option.value }))
          : [],
      }));
  } catch {
    return [];
  }
}

export function createConversation(title: string, userId: string | null): ConversationRow {
  const id = createId("conv");
  const createdAt = nowIso();
  getDb()
    .prepare(
      `
      INSERT INTO conversations (
        id, user_id, title, fixed_prompt_enabled, fixed_prompt, created_at, updated_at
      ) VALUES (?, ?, ?, 0, NULL, ?, ?)
    `,
    )
    .run(id, userId, title, createdAt, createdAt);

  const conversation = getConversation(id);
  if (!conversation) {
    throw new Error("会话创建失败");
  }
  return conversation;
}

export function getConversation(id: string): ConversationRow | null {
  return castRow<ConversationRow>(
    getDb().prepare("SELECT * FROM conversations WHERE id = ? LIMIT 1").get(id),
  );
}

export function updateConversationFixedPrompt(
  id: string,
  input: { enabled: boolean; fixedPrompt: string | null },
): ConversationRow {
  const existing = getConversation(id);
  if (!existing) {
    throw new Error("会话不存在");
  }

  const fixedPrompt = normalizeConversationFixedPrompt(input.fixedPrompt);
  const enabled = input.enabled && Boolean(fixedPrompt);
  getDb()
    .prepare(
      `
      UPDATE conversations
      SET fixed_prompt_enabled = ?, fixed_prompt = ?, updated_at = ?
      WHERE id = ?
    `,
    )
    .run(enabled ? 1 : 0, fixedPrompt, nowIso(), id);

  const updated = getConversation(id);
  if (!updated) {
    throw new Error("会话固定提示词更新失败");
  }
  return updated;
}

export function listConversations(input: { userId: string; isAdmin: boolean; limit?: number }): ConversationRow[] {
  const limit = Math.min(Math.max(input.limit ?? 30, 1), 60);
  if (input.isAdmin) {
    return castRows<ConversationRow>(
      getDb().prepare("SELECT * FROM conversations ORDER BY updated_at DESC LIMIT ?").all(limit),
    );
  }

  return castRows<ConversationRow>(
    getDb()
      .prepare("SELECT * FROM conversations WHERE user_id = ? ORDER BY updated_at DESC LIMIT ?")
      .all(input.userId, limit),
  );
}

export function touchConversation(id: string): void {
  getDb().prepare("UPDATE conversations SET updated_at = ? WHERE id = ?").run(nowIso(), id);
}

export function createConversationMessage(input: {
  conversationId: string;
  role: "user" | "assistant";
  content: string;
  taskId: string | null;
  imageId: string | null;
}): ConversationMessageRow {
  const id = createId("msg");
  const createdAt = nowIso();
  getDb()
    .prepare(
      `
      INSERT INTO conversation_messages (
        id, conversation_id, role, content, task_id, image_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `,
    )
    .run(
      id,
      input.conversationId,
      input.role,
      input.content,
      input.taskId,
      input.imageId,
      createdAt,
    );
  touchConversation(input.conversationId);

  const message = getConversationMessage(id);
  if (!message) {
    throw new Error("会话消息创建失败");
  }
  return message;
}

export function getConversationMessage(id: string): ConversationMessageRow | null {
  return castRow<ConversationMessageRow>(
    getDb().prepare("SELECT * FROM conversation_messages WHERE id = ? LIMIT 1").get(id),
  );
}

/** 最近的 200 条，按时间先后排列 */
export function listConversationMessages(conversationId: string): ConversationMessageRow[] {
  return castRows<ConversationMessageRow>(
    getDb()
      .prepare("SELECT * FROM conversation_messages WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 200")
      .all(conversationId),
  ).reverse();
}

/** 最近的 100 个，按时间先后排列 */
export function listConversationTasks(conversationId: string): GenerationTaskRow[] {
  return castRows<GenerationTaskRow>(
    getDb()
      .prepare("SELECT * FROM generation_tasks WHERE conversation_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 100")
      .all(conversationId),
  ).reverse();
}

export function deleteConversationWithGeneratedImages(conversationId: string): {
  conversation: ConversationRow;
  images: GeneratedImageRow[];
} {
  const conversation = getConversation(conversationId);
  if (!conversation) {
    throw new Error("会话不存在");
  }

  const images = castRows<GeneratedImageRow>(
    getDb()
      .prepare(
        `
        SELECT gi.*
        FROM generated_images gi
        INNER JOIN generation_tasks gt ON gt.id = gi.task_id
        WHERE gt.conversation_id = ?
        ORDER BY gi.created_at ASC
        LIMIT 1000
      `,
      )
      .all(conversationId),
  );
  const imageIds = images.map((image) => image.id);
  const database = getDb();

  database.exec("BEGIN IMMEDIATE");
  try {
    const active = castRows<{ id: string }>(
      database
        .prepare("SELECT id FROM generation_tasks WHERE conversation_id = ? AND status IN ('queued', 'processing')")
        .all(conversationId),
    );
    for (const { id } of active) {
      cancelTask(id); // 先退回预扣，再删除任务
    }
    if (imageIds.length > 0) {
      const placeholders = imageIds.map(() => "?").join(", ");
      database
        .prepare(`UPDATE templates SET source_image_id = NULL, updated_at = ? WHERE source_image_id IN (${placeholders})`)
        .run(nowIso(), ...imageIds);
    }
    database.prepare("DELETE FROM conversation_messages WHERE conversation_id = ?").run(conversationId);
    database
      .prepare(
        `
        DELETE FROM generated_images
        WHERE task_id IN (SELECT id FROM generation_tasks WHERE conversation_id = ?)
      `,
      )
      .run(conversationId);
    database.prepare("DELETE FROM generation_tasks WHERE conversation_id = ?").run(conversationId);
    database.prepare("DELETE FROM conversations WHERE id = ?").run(conversationId);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  return { conversation, images };
}

export function getLatestConversationTask(conversationId: string): GenerationTaskRow | null {
  return castRow<GenerationTaskRow>(
    getDb()
      .prepare("SELECT * FROM generation_tasks WHERE conversation_id = ? ORDER BY created_at DESC LIMIT 1")
      .get(conversationId),
  );
}

export function getLatestConversationImage(conversationId: string): GeneratedImageRow | null {
  return castRow<GeneratedImageRow>(
    getDb()
      .prepare(
        `
        SELECT gi.*
        FROM generated_images gi
        INNER JOIN generation_tasks gt ON gt.id = gi.task_id
        WHERE gt.conversation_id = ?
        ORDER BY gi.created_at DESC
        LIMIT 1
      `,
      )
      .get(conversationId),
  );
}

export function getConversationImageMap(conversationId: string): Map<string, GeneratedImageRow> {
  const rows = castRows<GeneratedImageRow>(
    getDb()
      .prepare(
        `
        SELECT gi.*
        FROM generated_images gi
        INNER JOIN generation_tasks gt ON gt.id = gi.task_id
        WHERE gt.conversation_id = ?
        ORDER BY gi.created_at ASC
        LIMIT 200
      `,
      )
      .all(conversationId),
  );
  return new Map(rows.map((image) => [image.id, image]));
}

export function createGenerationTask(input: CreateTaskInput): GenerationTaskRow {
  const database = getDb();
  const id = createId("task");
  const createdAt = nowIso();
  const costEstimate = input.quantity * (input.costPerImage ?? appConfig.costPerImage);

  try {
    database.exec("BEGIN IMMEDIATE");
    const existingConversation = input.conversationId ? getConversation(input.conversationId) : null;
    const conversation = existingConversation ?? createConversation(titleFromPrompt(input.prompt, "新的图片会话"), input.userId);
    const conversationId = conversation.id;
    const activeFixedPrompt =
      input.applyFixedPrompt === false || conversation.fixed_prompt_enabled !== 1
        ? null
        : conversation.fixed_prompt;
    const composedPrompt = composeConversationPrompt(input.prompt, activeFixedPrompt);
    if (!composedPrompt.finalPrompt) {
      throw new Error("prompt 不能为空");
    }

    database
      .prepare(
        `
        INSERT INTO generation_tasks (
          id, user_id, conversation_id, mode, status, progress_stage, prompt, fixed_prompt, prompt_suffix,
          negative_prompt, size, quantity, requested_concurrency, template_id,
          source_image_id, reference_image_id, reference_image_ids, reference_strength, style_strength, cost_estimate,
          model_id, model_name, quality, resolution, requested_size, reference_count, credits_per_image, credits_surcharge, credits_per_usd,
          error_message, created_at, started_at, completed_at
        ) VALUES (?, ?, ?, ?, 'queued', 'queued', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, NULL, NULL)
      `,
      )
      .run(
        id,
        input.userId,
        conversationId,
        input.mode,
        composedPrompt.finalPrompt,
        composedPrompt.fixedPrompt,
        composedPrompt.promptSuffix,
        input.negativePrompt,
        input.size,
        input.quantity,
        input.requestedConcurrency ?? null,
        input.templateId,
        input.sourceImageId,
        input.referenceImageId ?? null,
        JSON.stringify(input.referenceImageIds ?? []),
        input.referenceStrength,
        input.styleStrength,
        costEstimate,
        input.modelId ?? null,
        input.modelName ?? null,
        input.quality ?? null,
        input.resolution ?? "auto",
        input.requestedSize ?? null,
        new Set([input.sourceImageId, input.referenceImageId, ...(input.referenceImageIds ?? [])].filter(Boolean)).size,
        input.creditsPerImage ?? null,
        input.creditsSurcharge ?? 0,
        input.creditsPerUsd ?? null,
        createdAt,
      );

    const credits = wholeCredits((input.creditsPerImage ?? 0) * input.quantity + (input.creditsSurcharge ?? 0));
    if (input.userId) {
      reserveTaskCredits(database, { userId: input.userId, taskId: id, amount: credits, unit: getCreditSettings().creditUnit, rechargeEnabled: isTopupAvailable() });
      database.prepare("UPDATE generation_tasks SET credits_charged = ?, credits_quoted = ? WHERE id = ?").run(credits, credits, id);
    }
    syncTaskFinance(id);

    createConversationMessage({
      conversationId,
      role: "user",
      content: composedPrompt.messageContent,
      taskId: id,
      imageId: input.sourceImageId,
    });
    touchConversation(conversationId);
    database.exec("COMMIT");
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Ignore rollback failures when SQLite has already closed the transaction.
    }
    throw error;
  }

  const task = getGenerationTask(id);
  if (!task) {
    throw new Error("任务创建失败");
  }
  return task;
}

export function listGenerationTasks(input: ListTasksInput): GenerationTaskRow[] {
  const database = getDb();
  const boundedLimit = Math.min(Math.max(input.limit, 1), 50);
  const where: string[] = [];
  const params: Array<string | number> = [];

  if (!input.isAdmin) {
    where.push("user_id = ?");
    params.push(input.userId);
  }

  if (input.statuses.length > 0) {
    const placeholders = input.statuses.map(() => "?").join(", ");
    where.push(`status IN (${placeholders})`);
    params.push(...input.statuses);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  return castRows<GenerationTaskRow>(
    database
      .prepare(`SELECT * FROM generation_tasks ${whereSql} ORDER BY created_at DESC LIMIT ?`)
      .all(...params, boundedLimit),
  );
}

export function getGenerationTask(id: string): GenerationTaskRow | null {
  return castRow<GenerationTaskRow>(
    getDb()
      .prepare("SELECT * FROM generation_tasks WHERE id = ? LIMIT 1")
      .get(id),
  );
}

export function getTaskImages(taskId: string): GeneratedImageRow[] {
  return castRows<GeneratedImageRow>(
    getDb()
      .prepare("SELECT * FROM generated_images WHERE task_id = ? ORDER BY created_at ASC LIMIT 20")
      .all(taskId),
  );
}

export function claimNextQueuedTask(): GenerationTaskRow | null {
  return claimQueuedTasks(1)[0] ?? null;
}

export function claimQueuedTasks(limit: number): GenerationTaskRow[] {
  const database = getDb();
  const boundedLimit = normalizeImageConcurrency(limit);
  const startedAt = nowIso();

  try {
    database.exec("BEGIN IMMEDIATE");
    const queued = castRows<{ id: string }>(
      database
        .prepare("SELECT id FROM generation_tasks WHERE status = 'queued' ORDER BY created_at ASC, id ASC LIMIT ?")
        .all(boundedLimit),
    );

    if (queued.length === 0) {
      database.exec("COMMIT");
      return [];
    }

    const ids = queued.map((row) => row.id);
    const placeholders = ids.map(() => "?").join(", ");
    database
      .prepare(
        `
        UPDATE generation_tasks
        SET status = 'processing', progress_stage = 'requesting', started_at = ?, heartbeat_at = NULL, error_message = NULL
        WHERE status = 'queued' AND id IN (${placeholders})
      `,
      )
      .run(startedAt, ...ids);

    database.exec("COMMIT");
    const taskMap = new Map(ids.map((id) => [id, getGenerationTask(id)]));
    return ids.map((id) => taskMap.get(id)).filter((task): task is GenerationTaskRow => Boolean(task));
  } catch (error) {
    try {
      database.exec("ROLLBACK");
    } catch {
      // Ignore rollback failures when SQLite has already closed the transaction.
    }
    throw error;
  }
}

export function updateTaskProgressStage(taskId: string, stage: TaskProgressStage): void {
  getDb()
    .prepare("UPDATE generation_tasks SET progress_stage = ? WHERE id = ? AND status = 'processing'")
    .run(stage, taskId);
}

/** worker 处理期间定期调用，用来区分“仍在运行的长任务”和“worker 已退出的任务” */
export function touchTaskHeartbeat(taskId: string): void {
  getDb()
    .prepare("UPDATE generation_tasks SET heartbeat_at = ? WHERE id = ? AND status = 'processing'")
    .run(nowIso(), taskId);
}

/** 将超过期限没有心跳的 processing 任务标记为失败；与普通失败一样不占用额度 */
export function failStuckTasks(maxSilenceMs: number, now = Date.now()): number {
  const cutoff = new Date(now - maxSilenceMs).toISOString();
  const stuck = castRows<{ id: string }>(
    getDb()
      .prepare(
        "SELECT id FROM generation_tasks WHERE status = 'processing' AND COALESCE(heartbeat_at, started_at, created_at) < ?",
      )
      .all(cutoff),
  );
  for (const { id } of stuck) {
    markTaskFailed(id, "生成服务曾中断，任务未能完成。已退回本次消耗，请重新提交。");
  }
  return stuck.length;
}

function settleTask(task: GenerationTaskRow, credits: number, note: string): void {
  // 积分上线前的任务没有单价，也没有流水
  if (!task.user_id || task.credits_per_image === null || !getUserById(task.user_id)) {
    return;
  }
  const charged = settleTaskCredits(getDb(), { userId: task.user_id, taskId: task.id, amount: credits, note });
  getDb().prepare("UPDATE generation_tasks SET credits_charged = ? WHERE id = ?").run(charged, task.id);
}

/**
 * 记录上游的真实成本、token 用量和实际使用的渠道。任务失败、停止甚至已随会话删除时也要记录，
 * 因为部分请求可能已经计费。
 */
export function recordTaskUpstreamUsage(
  taskId: string,
  usage: { costUsd: number | null; tokens: UsageTokens | null; channel: { id: string; name: string } | null },
): void {
  const { channel, costUsd, tokens } = usage;
  getDb()
    .prepare(
      `
      UPDATE task_finance
      SET upstream_cost_usd = ?, text_tokens_in = ?, image_tokens_in = ?, image_tokens_out = ?, channel_id = ?, channel_name = ?
      WHERE task_id = ?
    `,
    )
    .run(
      costUsd, tokens?.textIn ?? null, tokens?.imageIn ?? null, tokens?.imageOut ?? null,
      channel?.id ?? null, channel?.name ?? null, taskId,
    );
}

function getTaskUpstreamCost(taskId: string): number | null {
  const row = castRow<{ cost: number | null }>(
    getDb().prepare("SELECT upstream_cost_usd AS cost FROM task_finance WHERE task_id = ?").get(taskId),
  );
  return row?.cost ?? null;
}

/** 文件已写入存储、等待入库的图片 */
export interface CompletedImage {
  id: string;
  filePath: string;
  width: number;
  height: number;
  /** 从文件读取的实际像素 */
  pixels: { width: number; height: number } | null;
}

/**
 * 图片入库、结算和任务完成在同一个事务里，因此“图片保留”和“全额退款”不会同时发生。
 * 任务已被停止或判定失败时不写入任何内容并返回 false，调用方应删除图片文件。
 * 图片少于请求张数时只收实际张数的费用，shortfall 是给用户看的原因。
 */
export function completeTask(taskId: string, images: CompletedImage[], shortfall: string | null = null): boolean {
  return atomic(() => finishSucceededTask(taskId, images, shortfall));
}

function finishSucceededTask(taskId: string, images: CompletedImage[], shortfall: string | null): boolean {
  const completedAt = nowIso();
  const task = getGenerationTask(taskId);
  if (!task) {
    return false;
  }

  const imageCount = images.length;
  const partial = imageCount < task.quantity;
  const problem = partial
    ? `只生成了 ${imageCount} / ${task.quantity} 张，未生成的部分不收费。${shortfall ? `原因：${shortfall}` : ""}`.slice(0, 1000)
    : null;
  const cost = (task.cost_estimate / task.quantity) * imageCount;
  const result = getDb()
    .prepare(
      "UPDATE generation_tasks SET status = 'succeeded', progress_stage = 'completed', completed_at = ?, error_message = ?, image_count = ?, cost_estimate = ? WHERE id = ? AND status = 'processing'",
    )
    .run(completedAt, problem, imageCount, cost, taskId);

  if (result.changes !== 1) {
    return false;
  }
  for (const image of images) {
    createGeneratedImage({ ...image, taskId, prompt: task.prompt, mode: task.mode, templateId: task.template_id });
  }
  const quoted = wholeCredits((task.credits_per_image ?? 0) * imageCount + (task.credits_surcharge ?? 0));
  // 成本由 worker 在此之前写入；中转渠道或上游没有返回时为 null，按报价收取
  const credits = settledCredits(quoted, getTaskUpstreamCost(taskId), task.credits_per_usd);
  settleTask(
    task,
    credits,
    [
      partial ? `实际返回 ${imageCount} 张` : "",
      credits < quoted ? `按实际用量结算 ${credits}（预计 ${quoted}）` : "",
      "退回差额",
    ].filter(Boolean).join("，"),
  );
  syncTaskFinance(taskId);

  if (task.conversation_id) {
    if (imageCount > 0) {
      createConversationMessage({
        conversationId: task.conversation_id,
        role: "assistant",
        content: imageCount > 1 ? `生成完成，共 ${imageCount} 张` : "生成完成",
        taskId,
        imageId: imageCount === 1 ? images[0].id : null,
      });
    }
    touchConversation(task.conversation_id);
  }

  upsertUsageDaily({ succeeded: 1, failed: 0, images: imageCount, cost });
  return true;
}

export function markTaskFailed(taskId: string, message: string): void {
  atomic(() => finishFailedTask(taskId, message));
}

function finishFailedTask(taskId: string, message: string): void {
  const task = getGenerationTask(taskId);
  if (!task) {
    return;
  }

  const result = getDb()
    .prepare(
      "UPDATE generation_tasks SET status = 'failed', progress_stage = 'failed', completed_at = ?, error_message = ? WHERE id = ? AND status = 'processing'",
    )
    .run(nowIso(), message.slice(0, 1000), taskId);

  if (result.changes !== 1) {
    return;
  }
  settleTask(task, 0, "生成失败，全额退回");
  syncTaskFinance(taskId);

  if (task.conversation_id) {
    createConversationMessage({
      conversationId: task.conversation_id,
      role: "assistant",
      content: `生成失败：${message.slice(0, 220)}`,
      taskId,
      imageId: null,
    });
  }

  upsertUsageDaily({ succeeded: 0, failed: 1, images: 0, cost: task.cost_estimate });
}

export const taskStoppedMessage = "用户已停止生成";

export function cancelGenerationTask(taskId: string): GenerationTaskRow | null {
  return atomic(() => cancelTask(taskId));
}

function cancelTask(taskId: string): GenerationTaskRow | null {
  const task = getGenerationTask(taskId);
  if (!task) {
    return null;
  }

  if (task.status !== "queued" && task.status !== "processing") {
    return task;
  }
  settleTask(task, 0, "已停止生成，全额退回");

  getDb()
    .prepare(
      `
      UPDATE generation_tasks
      SET status = 'failed', progress_stage = 'canceled', completed_at = ?, error_message = ?
      WHERE id = ? AND status IN ('queued', 'processing')
    `,
    )
    .run(nowIso(), taskStoppedMessage, taskId);
  syncTaskFinance(taskId);

  if (task.conversation_id) {
    createConversationMessage({
      conversationId: task.conversation_id,
      role: "assistant",
      content: "已停止生成",
      taskId,
      imageId: null,
    });
  }

  return getGenerationTask(taskId);
}

export function isTaskStopped(taskId: string): boolean {
  const task = getGenerationTask(taskId);
  return task?.status === "failed" && task.error_message === taskStoppedMessage;
}

function upsertUsageDaily(input: { succeeded: number; failed: number; images: number; cost: number }): void {
  const date = localDateKey();
  getDb()
    .prepare(
      `
      INSERT INTO usage_daily (
        date, total_tasks, succeeded_tasks, failed_tasks, total_images, estimated_cost
      ) VALUES (?, 1, ?, ?, ?, ?)
      ON CONFLICT(date) DO UPDATE SET
        total_tasks = total_tasks + 1,
        succeeded_tasks = succeeded_tasks + excluded.succeeded_tasks,
        failed_tasks = failed_tasks + excluded.failed_tasks,
        total_images = total_images + excluded.total_images,
        estimated_cost = estimated_cost + excluded.estimated_cost
    `,
    )
    .run(date, input.succeeded, input.failed, input.images, input.cost);
}

export function createGeneratedImage(input: {
  id?: string;
  taskId: string;
  filePath: string;
  width: number;
  height: number;
  /** 从文件读取的实际像素 */
  pixels?: { width: number; height: number } | null;
  prompt: string;
  mode: GenerationMode;
  templateId: string | null;
}): GeneratedImageRow {
  const id = input.id ?? createId("img");
  const createdAt = nowIso();
  getDb()
    .prepare(
      `
      INSERT INTO generated_images (
        id, task_id, file_path, width, height, pixel_width, pixel_height, prompt, mode, template_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    )
    .run(
      id,
      input.taskId,
      input.filePath,
      input.width,
      input.height,
      input.pixels?.width ?? null,
      input.pixels?.height ?? null,
      input.prompt,
      input.mode,
      input.templateId,
      createdAt,
    );

  const image = getGeneratedImage(id);
  if (!image) {
    throw new Error("图片记录创建失败");
  }
  return image;
}

export function getGeneratedImage(id: string): GeneratedImageRow | null {
  return castRow<GeneratedImageRow>(
    getDb()
      .prepare("SELECT * FROM generated_images WHERE id = ? LIMIT 1")
      .get(id),
  );
}

export function getGeneratedImageByFilePath(filePath: string): GeneratedImageRow | null {
  return castRow<GeneratedImageRow>(
    getDb()
      .prepare("SELECT * FROM generated_images WHERE file_path = ? LIMIT 1")
      .get(filePath),
  );
}

export function createSourceImage(input: {
  userId: string | null;
  filePath: string;
  width: number;
  height: number;
  originalName: string | null;
  mimeType: string | null;
}): SourceImageRow {
  const id = createId("src");
  const createdAt = nowIso();
  getDb()
    .prepare(
      `
      INSERT INTO source_images (
        id, user_id, file_path, width, height, original_name, mime_type, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `,
    )
    .run(id, input.userId, input.filePath, input.width, input.height, input.originalName, input.mimeType, createdAt);

  const source = getSourceImage(id);
  if (!source) {
    throw new Error("参考图记录创建失败");
  }
  return source;
}

export function getSourceImage(id: string): SourceImageRow | null {
  return castRow<SourceImageRow>(
    getDb()
      .prepare("SELECT * FROM source_images WHERE id = ? LIMIT 1")
      .get(id),
  );
}

export function getSourceImageByFilePath(filePath: string): SourceImageRow | null {
  return castRow<SourceImageRow>(
    getDb()
      .prepare("SELECT * FROM source_images WHERE file_path = ? LIMIT 1")
      .get(filePath),
  );
}

export function getImageFilePathById(id: string): string | null {
  const generated = getGeneratedImage(id);
  if (generated) {
    return generated.file_path;
  }

  const source = getSourceImage(id);
  return source?.file_path ?? null;
}

export function getCanvasProject(userId: string | null): CanvasProjectRow | null {
  return castRow<CanvasProjectRow>(
    getDb()
      .prepare("SELECT * FROM canvas_projects WHERE user_id IS ? LIMIT 1")
      .get(userId),
  );
}

/** 没有画布时是 null；加入版本之前保存的画布没有版本，用它的 id 代替 */
export function canvasVersion(row: CanvasProjectRow | null): string | null {
  return row && (row.version ?? row.id);
}

/** 只有现在的版本仍是 baseVersion 才保存。否则什么都不改，saved 为 false，project 是现在的那份；没有画布时是 null */
export function saveCanvasProject(input: {
  userId: string | null;
  baseVersion: string | null;
  format: number;
  name?: string | null;
  snapshot: unknown | null;
}): { saved: boolean; project: CanvasProjectRow | null } {
  const snapshotJson = JSON.stringify(input.snapshot ?? null);
  // 比较和写入在同一个写事务里：分开做的话，中间别处可能刚好保存过
  return atomic((database) => {
    const existing = getCanvasProject(input.userId);
    if (canvasVersion(existing) !== input.baseVersion) {
      return { saved: false, project: existing };
    }
    const id = existing?.id ?? createId("canvas");
    const now = nowIso();
    const name = input.name?.trim() || existing?.name || "默认画布";

    database
      .prepare(
        `
        INSERT INTO canvas_projects (
          id, user_id, name, snapshot_json, version, snapshot_format, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(user_id) DO UPDATE SET
          name = excluded.name,
          snapshot_json = excluded.snapshot_json,
          version = excluded.version,
          snapshot_format = excluded.snapshot_format,
          updated_at = excluded.updated_at
      `,
      )
      .run(id, input.userId, name, snapshotJson, createId("cver"), input.format, existing?.created_at ?? now, now);

    return { saved: true, project: getCanvasProject(input.userId) };
  });
}

/** ownerId 单独传入：还没有画布时也要说明是谁的 */
export function toPublicCanvasProject(row: CanvasProjectRow | null, ownerId: string): PublicCanvasProject {
  if (!row) {
    return {
      id: "canvas_empty",
      ownerId,
      name: "默认画布",
      snapshot: null,
      version: null,
      format: null,
      updatedAt: nowIso(),
    };
  }

  let snapshot: unknown | null = null;
  try {
    snapshot = JSON.parse(row.snapshot_json) as unknown;
  } catch {
    snapshot = null;
  }

  return {
    id: row.id,
    ownerId,
    name: row.name,
    snapshot,
    version: canvasVersion(row),
    format: row.snapshot_format,
    updatedAt: row.updated_at,
  };
}

export function listImages(
  input: ListImagesInput,
): Array<
  GeneratedImageRow & {
    template_name: string | null;
    model_id: string | null;
    model_name: string | null;
    user_id: string | null;
    user_name: string | null;
    user_email: string | null;
  }
> {
  const database = getDb();
  const where: string[] = [];
  const params: Array<string | number> = [];

  if (input.mode) {
    if (input.mode === "image_to_image") {
      where.push("gi.mode IN ('image_to_image', 'edit_image')");
    } else {
      where.push("gi.mode = ?");
      params.push(input.mode);
    }
  }

  if (input.templateId) {
    where.push("gi.template_id = ?");
    params.push(input.templateId);
  }

  if (input.keyword) {
    where.push("gi.prompt LIKE ?");
    params.push(`%${input.keyword}%`);
  }

  if (input.userId && !input.isAdmin) {
    where.push("gt.user_id = ?");
    params.push(input.userId);
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";
  const pageSize = Math.min(Math.max(input.pageSize, 1), 60);
  const offset = (Math.max(input.page, 1) - 1) * pageSize;

  return castRows<
    GeneratedImageRow & {
      template_name: string | null;
      model_id: string | null;
      model_name: string | null;
      user_id: string | null;
      user_name: string | null;
      user_email: string | null;
    }
  >(
    database
    .prepare(
      `
      SELECT
        gi.*,
        t.name AS template_name,
        gt.model_id AS model_id,
        gt.model_name AS model_name,
        gt.size AS task_size,
        gt.resolution AS task_resolution,
        gt.quality AS task_quality,
        gt.credits_charged AS task_credits,
        gt.user_id AS user_id,
        u.name AS user_name,
        u.email AS user_email
      FROM generated_images gi
      INNER JOIN generation_tasks gt ON gt.id = gi.task_id
      LEFT JOIN templates t ON t.id = gi.template_id
      LEFT JOIN users u ON u.id = gt.user_id
      ${whereSql}
      ORDER BY gi.created_at DESC
      LIMIT ? OFFSET ?
    `,
    )
      .all(...params, pageSize, offset),
  );
}

function uniqueIds(ids: string[]): string[] {
  return Array.from(new Set(ids.map((id) => id.trim()).filter(Boolean)));
}

export function getGeneratedImagesByIds(ids: string[]): GeneratedImageRow[] {
  const safeIds = uniqueIds(ids);
  if (safeIds.length === 0) {
    return [];
  }
  const placeholders = safeIds.map(() => "?").join(", ");
  return castRows<GeneratedImageRow>(
    getDb()
      .prepare(`SELECT * FROM generated_images WHERE id IN (${placeholders}) LIMIT ${safeIds.length}`)
      .all(...safeIds),
  );
}

export function listExpiredGeneratedImages(cutoffIso: string, limit = 200): GeneratedImageRow[] {
  const safeLimit = Math.min(Math.max(Math.floor(limit), 1), 1000);
  return castRows<GeneratedImageRow>(
    getDb()
      .prepare("SELECT * FROM generated_images WHERE created_at < ? ORDER BY created_at ASC LIMIT ?")
      .all(cutoffIso, safeLimit),
  );
}

export function deleteGeneratedImagesByIds(ids: string[]): GeneratedImageRow[] {
  const existing = getGeneratedImagesByIds(ids);
  if (existing.length === 0) {
    return [];
  }

  const imageIds = existing.map((image) => image.id);
  const placeholders = imageIds.map(() => "?").join(", ");
  const database = getDb();
  const timestamp = nowIso();

  database.exec("BEGIN IMMEDIATE");
  try {
    database
      .prepare(`UPDATE conversation_messages SET image_id = NULL WHERE image_id IN (${placeholders})`)
      .run(...imageIds);
    database
      .prepare(`UPDATE templates SET source_image_id = NULL, updated_at = ? WHERE source_image_id IN (${placeholders})`)
      .run(timestamp, ...imageIds);
    database
      .prepare(`DELETE FROM generated_images WHERE id IN (${placeholders})`)
      .run(...imageIds);
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }

  return existing;
}

export function listTemplates(input: ListTemplatesInput | TemplateCategory = {}): TemplateRow[] {
  const normalized: ListTemplatesInput = typeof input === "string" ? { category: input } : input;
  const where: string[] = [];
  const params: Array<string | number> = [];
  const scope = normalized.scope ?? "all";

  if (normalized.category) {
    where.push("category = ?");
    params.push(normalized.category);
  }

  if (scope === "platform") {
    where.push("owner_user_id IS NULL");
  } else if (scope === "user") {
    where.push("owner_user_id = ?");
    params.push(normalized.userId ?? "");
  } else if (normalized.userId) {
    where.push("(owner_user_id IS NULL OR owner_user_id = ?)");
    params.push(normalized.userId);
  } else {
    where.push("owner_user_id IS NULL");
  }

  const whereSql = where.length > 0 ? `WHERE ${where.join(" AND ")}` : "";

  return castRows<TemplateRow>(
    getDb()
      .prepare(
        `
        SELECT *
        FROM templates
        ${whereSql}
        ORDER BY
          CASE WHEN owner_user_id IS NULL THEN 0 ELSE 1 END,
          CASE category WHEN 'use_case' THEN 1 WHEN 'platform' THEN 2 ELSE 3 END,
          created_at ASC
        LIMIT 300
      `,
      )
      .all(...params),
  );
}

export function getTemplate(id: string): TemplateRow | null {
  return castRow<TemplateRow>(
    getDb()
      .prepare("SELECT * FROM templates WHERE id = ? LIMIT 1")
      .get(id),
  );
}

export function createTemplate(input: CreateTemplateInput): TemplateRow {
  const id = createId("tpl");
  const createdAt = nowIso();

  getDb()
    .prepare(
      `
      INSERT INTO templates (
        id, owner_user_id, name, category, description, default_prompt, default_negative_prompt,
        default_size, default_reference_strength, default_style_strength,
        source_image_id, template_variables, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    )
    .run(
      id,
      input.ownerUserId ?? null,
      input.name,
      input.category,
      input.description,
      input.defaultPrompt,
      input.defaultNegativePrompt,
      input.defaultSize,
      input.defaultReferenceStrength,
      input.defaultStyleStrength,
      input.sourceImageId,
      serializeTemplateVariables(input.templateVariables),
      createdAt,
      createdAt,
    );

  const template = getTemplate(id);
  if (!template) {
    throw new Error("模板创建失败");
  }
  return template;
}

export function updateTemplate(id: string, input: UpdateTemplateInput): TemplateRow {
  const existing = getTemplate(id);
  if (!existing) {
    throw new Error("模板不存在");
  }

  const merged = {
    name: input.name ?? existing.name,
    category: input.category ?? existing.category,
    description: input.description === undefined ? existing.description : input.description,
    defaultPrompt: input.defaultPrompt ?? existing.default_prompt,
    defaultNegativePrompt:
      input.defaultNegativePrompt === undefined ? existing.default_negative_prompt : input.defaultNegativePrompt,
    defaultSize: input.defaultSize ?? existing.default_size,
    defaultReferenceStrength: input.defaultReferenceStrength ?? existing.default_reference_strength,
    defaultStyleStrength: input.defaultStyleStrength ?? existing.default_style_strength,
    sourceImageId: input.sourceImageId === undefined ? existing.source_image_id : input.sourceImageId,
    templateVariables:
      input.templateVariables === undefined ? existing.template_variables : serializeTemplateVariables(input.templateVariables),
  };

  getDb()
    .prepare(
      `
      UPDATE templates
      SET name = ?, category = ?, description = ?, default_prompt = ?,
        default_negative_prompt = ?, default_size = ?, default_reference_strength = ?,
        default_style_strength = ?, source_image_id = ?, template_variables = ?, updated_at = ?
      WHERE id = ?
    `,
    )
    .run(
      merged.name,
      merged.category,
      merged.description,
      merged.defaultPrompt,
      merged.defaultNegativePrompt,
      merged.defaultSize,
      merged.defaultReferenceStrength,
      merged.defaultStyleStrength,
      merged.sourceImageId,
      merged.templateVariables,
      nowIso(),
      id,
    );

  const updated = getTemplate(id);
  if (!updated) {
    throw new Error("模板更新失败");
  }
  return updated;
}

export function deleteTemplate(id: string): TemplateRow {
  const existing = getTemplate(id);
  if (!existing) {
    throw new Error("模板不存在");
  }

  getDb().prepare("DELETE FROM templates WHERE id = ?").run(id);
  return existing;
}

/** task_finance 里任务的上游成本：优先用真实数据；成功但没有数据的按单张成本估算，失败的不计 */
const upstreamCostSql = "COALESCE(upstream_cost_usd, CASE WHEN status = 'succeeded' THEN estimated_cost_usd ELSE 0 END)";

/** 从某个时间起全部任务的报价、成本和实收，按时间先后排列；会话删除后仍然保留（尺寸和画质除外） */
export function listTaskAudit(since: string): TaskAuditRow[] {
  return castRows<TaskAuditRow>(
    getDb()
      .prepare(
        `
        SELECT f.*, t.requested_size, t.quality, t.quantity, m.gateway_channel_id
        FROM task_finance f
        LEFT JOIN generation_tasks t ON t.id = f.task_id
        LEFT JOIN image_models m ON m.id = f.model_id
        WHERE f.created_at >= ? ORDER BY f.created_at ASC
      `,
      )
      .all(since),
  );
}

function financeSince(start: string): FinanceSummary {
  const credits = castRow<{ allowance: number; balance: number }>(
    getDb()
      .prepare(
        `
        SELECT -COALESCE(SUM(allowance_delta), 0) AS allowance, -COALESCE(SUM(balance_delta), 0) AS balance
        FROM credit_ledger WHERE type IN ('consume', 'refund') AND created_at >= ?
      `,
      )
      .get(start),
  );
  const tasks = castRow<{ cost: number; measured: number; succeeded: number }>(
    getDb()
      .prepare(
        `
        SELECT COALESCE(SUM(${upstreamCostSql}), 0) AS cost,
          COALESCE(SUM(CASE WHEN status = 'succeeded' AND upstream_cost_usd IS NOT NULL THEN 1 ELSE 0 END), 0) AS measured,
          COALESCE(SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END), 0) AS succeeded
        FROM task_finance WHERE created_at >= ?
      `,
      )
      .get(start),
  );
  const usage = listTaskAudit(start).filter((row) => row.credits_per_usd !== null && row.status === "succeeded").map(auditTask);
  return {
    usageTasks: usage.length,
    cappedTasks: usage.filter((item) => item.result === "capped").length,
    shortfallCredits: usage.reduce((sum, item) => sum + item.shortfall, 0),
    credits: (credits?.allowance ?? 0) + (credits?.balance ?? 0),
    allowanceCredits: credits?.allowance ?? 0,
    balanceCredits: credits?.balance ?? 0,
    upstreamCostUsd: tasks?.cost ?? 0,
    measuredTasks: tasks?.measured ?? 0,
    succeededTasks: tasks?.succeeded ?? 0,
  };
}

interface ModelFinanceRow {
  model_id: string | null;
  model_name: string | null;
  tasks: number;
  images: number;
  credits: number;
  cost: number;
  reference_tokens: number | null;
}

function financeByModel(start: string): ModelFinance[] {
  return castRows<ModelFinanceRow>(
    getDb()
      .prepare(
        `
        SELECT model_id, MAX(model_name) AS model_name, COUNT(*) AS tasks,
          SUM(images) AS images,
          SUM(credits_charged) AS credits,
          SUM(${upstreamCostSql}) AS cost,
          SUM(CASE WHEN reference_count > 0 THEN image_tokens_in END) * 1.0
            / NULLIF(SUM(CASE WHEN image_tokens_in > 0 THEN reference_count END), 0) AS reference_tokens
        FROM task_finance
        WHERE created_at >= ?
        GROUP BY model_id
        ORDER BY credits DESC, tasks DESC
        LIMIT 12
      `,
      )
      .all(start),
  ).map((row) => ({
    name: getCatalogModelLabel(row.model_id) ?? row.model_name ?? "未记录模型",
    tasks: row.tasks,
    images: row.images,
    credits: row.credits,
    upstreamCostUsd: row.cost,
    tokensPerReference: row.reference_tokens === null ? null : Math.round(row.reference_tokens),
  }));
}

export function getAdminStats(): AdminStats {
  const database = getDb();
  const todayStart = startOfLocalDay();
  const weekStart = startOfLocalWeek();
  const monthStart = monthStartIso();
  const runtimeSettings = getRuntimeImageSettings();
  type StatsRangeRow = {
    totalTasks: number;
    succeededTasks: number | null;
    failedTasks: number | null;
    totalImages: number;
    estimatedCost: number | null;
  };
  const emptyRange: StatsRangeRow = {
    totalTasks: 0,
    succeededTasks: 0,
    failedTasks: 0,
    totalImages: 0,
    estimatedCost: 0,
  };

  const readRange = (start: string) =>
    castRow<StatsRangeRow>(
      database
        .prepare(
          `
        SELECT
          COUNT(*) AS totalTasks,
          SUM(CASE WHEN status = 'succeeded' THEN 1 ELSE 0 END) AS succeededTasks,
          SUM(CASE WHEN status = 'failed' THEN 1 ELSE 0 END) AS failedTasks,
          COALESCE(SUM(images), 0) AS totalImages,
          COALESCE(SUM(${upstreamCostSql}), 0) AS estimatedCost
        FROM task_finance
        WHERE created_at >= ?
      `,
        )
        .get(start),
    );

  const today = readRange(todayStart) ?? emptyRange;
  const week = readRange(weekStart) ?? emptyRange;
  const weekTotal = week.totalTasks || 0;
  const weekFailed = week.failedTasks ?? 0;
  const failureRate = weekTotal > 0 ? Number(((weekFailed / weekTotal) * 100).toFixed(1)) : 0;
  const averageDuration = castRow<{ averageSeconds: number | null }>(
    database
      .prepare(
        `
        SELECT AVG((julianday(completed_at) - julianday(started_at)) * 86400) AS averageSeconds
        FROM generation_tasks
        WHERE created_at >= ? AND started_at IS NOT NULL AND completed_at IS NOT NULL
      `,
      )
      .get(weekStart),
  );
  const timeoutRow = castRow<{ count: number | null }>(
    database
      .prepare(
        `
        SELECT COUNT(*) AS count
        FROM generation_tasks
        WHERE created_at >= ?
          AND status = 'failed'
          AND (
            error_message LIKE '%超时%'
            OR error_message LIKE '%504%'
            OR error_message LIKE '%524%'
          )
      `,
      )
      .get(weekStart),
  );
  const popularTemplates = castRows<{ templateId: string; name: string; count: number }>(
    database
      .prepare(
        `
      SELECT gt.template_id AS templateId, COALESCE(t.name, '未命名模板') AS name, COUNT(*) AS count
      FROM generation_tasks gt
      LEFT JOIN templates t ON t.id = gt.template_id
      WHERE gt.template_id IS NOT NULL AND gt.created_at >= ?
      GROUP BY gt.template_id, t.name
      ORDER BY count DESC
      LIMIT 8
    `,
      )
      .all(weekStart),
  );
  const topErrors = castRows<{ message: string; count: number }>(
    database
      .prepare(
        `
      SELECT error_message AS message, COUNT(*) AS count
      FROM generation_tasks
      WHERE status = 'failed' AND error_message IS NOT NULL AND created_at >= ?
      GROUP BY error_message
      ORDER BY count DESC
      LIMIT 8
    `,
      )
      .all(weekStart),
  ).map((row) => ({
    message: row.message.length > 160 ? `${row.message.slice(0, 160)}...` : row.message,
    count: row.count,
  }));
  const userSuccessRanking = castRows<{
    userId: string | null;
    name: string | null;
    totalTasks: number;
    succeededTasks: number | null;
  }>(
    database
      .prepare(
        `
      SELECT
        gt.user_id AS userId,
        COALESCE(u.name, '未登录用户') AS name,
        COUNT(*) AS totalTasks,
        SUM(CASE WHEN gt.status = 'succeeded' THEN 1 ELSE 0 END) AS succeededTasks
      FROM generation_tasks gt
      LEFT JOIN users u ON u.id = gt.user_id
      WHERE gt.created_at >= ?
      GROUP BY gt.user_id, u.name
      ORDER BY totalTasks DESC
      LIMIT 8
    `,
      )
      .all(weekStart),
  ).map((row) => ({
    userId: row.userId,
    name: row.name ?? "未登录用户",
    totalTasks: row.totalTasks,
    succeededTasks: row.succeededTasks ?? 0,
    successRate: row.totalTasks > 0 ? Number((((row.succeededTasks ?? 0) / row.totalTasks) * 100).toFixed(1)) : 0,
  }));
  const groupUsage = castRows<{
    groupId: string | null;
    name: string;
    used: number | null;
    quota: number | null;
  }>(
    database
      .prepare(
        `
      SELECT
        ug.id AS groupId,
        COALESCE(ug.name, '未分组') AS name,
        COALESCE(SUM(used.credits), 0) AS used,
        MAX(COALESCE(u.monthly_quota, ug.monthly_quota)) AS quota
      FROM users u
      LEFT JOIN user_groups ug ON ug.id = u.group_id
      LEFT JOIN (
        SELECT user_id, -SUM(allowance_delta + balance_delta) AS credits FROM credit_ledger
        WHERE type IN ('consume', 'refund') AND allowance_month = ? GROUP BY user_id
      ) used ON used.user_id = u.id
      GROUP BY ug.id, ug.name
      ORDER BY used DESC
      LIMIT 8
    `,
      )
      .all(creditMonth()),
  ).map((row) => ({
    groupId: row.groupId,
    name: row.name,
    used: row.used ?? 0,
    quota: row.quota,
  }));

  return {
    finance: {
      today: financeSince(todayStart),
      week: financeSince(weekStart),
      month: financeSince(monthStart),
      models: financeByModel(monthStart),
      usdCnyRate: getCreditSettings().usdCnyRate,
    },
    today: {
      totalTasks: today.totalTasks,
      succeededTasks: today.succeededTasks ?? 0,
      failedTasks: today.failedTasks ?? 0,
      totalImages: today.totalImages,
      estimatedCost: Number((today.estimatedCost ?? 0).toFixed(2)),
    },
    week: {
      totalTasks: week.totalTasks,
      succeededTasks: week.succeededTasks ?? 0,
      failedTasks: week.failedTasks ?? 0,
      totalImages: week.totalImages,
      estimatedCost: Number((week.estimatedCost ?? 0).toFixed(2)),
    },
    popularTemplates,
    health: {
      provider: runtimeSettings.imageProvider,
      baseUrl: runtimeSettings.imageProvider === "openai_oauth" ? "OpenAI OAuth / Codex Responses" : runtimeSettings.sub2apiBaseUrl || "未配置渠道",
      imageModel: runtimeSettings.imageModel,
      imageConcurrency: runtimeSettings.imageConcurrency,
      timeoutStreak: getImageTimeoutStreak(),
      autoDegradedAt: getAppSetting("image_auto_degraded_at"),
      averageDurationSeconds:
        averageDuration?.averageSeconds === null || averageDuration?.averageSeconds === undefined
          ? null
          : Number(averageDuration.averageSeconds.toFixed(1)),
      failureRate,
      availabilityRate: weekTotal > 0 ? Number((100 - failureRate).toFixed(1)) : 100,
      weekTimeoutTasks: timeoutRow?.count ?? 0,
    },
    topErrors,
    userSuccessRanking,
    groupUsage,
  };
}

function publicProgressStage(row: GenerationTaskRow): TaskProgressStage {
  if (row.status === "queued") {
    return "queued";
  }
  if (row.status === "succeeded") {
    return "completed";
  }
  if (row.status === "failed") {
    return row.error_message === taskStoppedMessage || row.progress_stage === "canceled" ? "canceled" : "failed";
  }
  if (row.progress_stage === "requesting" || row.progress_stage === "generating" || row.progress_stage === "saving") {
    return row.progress_stage;
  }
  return "generating";
}

export function toPublicTask(row: GenerationTaskRow, images: GeneratedImageRow[] = []): PublicTask {
  return {
    id: row.id,
    userId: row.user_id,
    conversationId: row.conversation_id,
    mode: row.mode,
    status: row.status,
    progressStage: publicProgressStage(row),
    prompt: row.prompt,
    fixedPrompt: row.fixed_prompt,
    promptSuffix: row.prompt_suffix,
    negativePrompt: row.negative_prompt,
    size: row.size,
    resolution: row.resolution ?? "auto",
    requestedSize: row.requested_size,
    creditsCharged: row.credits_charged,
    creditsQuoted: row.credits_quoted ?? (row.credits_per_image === null ? null : row.credits_per_image * row.quantity + (row.credits_surcharge ?? 0)),
    usagePriced: row.credits_per_usd !== null,
    quality: row.quality,
    modelId: row.model_id,
    modelName: getCatalogModelLabel(row.model_id) ?? row.model_name,
    quantity: row.quantity,
    requestedConcurrency: row.requested_concurrency,
    templateId: row.template_id,
    sourceImageId: row.source_image_id,
    referenceImageId: row.reference_image_id,
    referenceImage: row.reference_image_id ? toPublicReferenceImage(row.reference_image_id) : null,
    referenceImages: (() => {
      try {
        const ids: string[] = row.reference_image_ids ? JSON.parse(row.reference_image_ids) : [];
        return ids.map((id) => toPublicReferenceImage(id)).filter((img): img is PublicSourceImage => img !== null);
      } catch {
        return [];
      }
    })(),
    referenceStrength: row.reference_strength,
    styleStrength: row.style_strength,
    costEstimate: row.cost_estimate,
    errorMessage: row.error_message,
    createdAt: row.created_at,
    startedAt: row.started_at,
    completedAt: row.completed_at,
    images: images.map((image) =>
      toPublicImage({
        ...image,
        template_name: null,
        model_id: row.model_id,
        model_name: row.model_name,
        task_size: row.size,
        task_resolution: row.resolution,
        task_quality: row.quality,
        task_credits: row.credits_charged,
      }),
    ),
  };
}

function toPublicReferenceImage(id: string): PublicSourceImage | null {
  const source = getSourceImage(id);
  if (source) {
    return toPublicSourceImage(source);
  }
  const generated = getGeneratedImage(id);
  if (!generated) {
    return null;
  }
  return {
    id: generated.id,
    url: imagePublicUrl(generated.file_path),
    width: generated.width,
    height: generated.height,
    originalName: null,
    mimeType: null,
    createdAt: generated.created_at,
  };
}

export function toPublicConversation(
  row: ConversationRow,
  options: {
    messages?: ConversationMessageRow[];
    tasks?: GenerationTaskRow[];
  } = {},
): PublicConversation {
  const latestTask = getLatestConversationTask(row.id);
  const latestImage = getLatestConversationImage(row.id);
  const imageMap = options.messages ? getConversationImageMap(row.id) : new Map<string, GeneratedImageRow>();

  return {
    id: row.id,
    userId: row.user_id,
    title: row.title,
    fixedPromptEnabled: row.fixed_prompt_enabled === 1,
    fixedPrompt: row.fixed_prompt,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    latestTask: latestTask ? toPublicTask(latestTask, getTaskImages(latestTask.id)) : null,
    latestImage: latestImage ? toPublicImage({ ...latestImage, template_name: null }) : null,
    messages: options.messages?.map((message) => toPublicConversationMessage(message, imageMap)),
    tasks: options.tasks?.map((task) => toPublicTask(task, getTaskImages(task.id))),
  };
}

export function toPublicConversationMessage(
  row: ConversationMessageRow,
  imageMap?: Map<string, GeneratedImageRow>,
): PublicConversationMessage {
  const image = row.image_id ? imageMap?.get(row.image_id) ?? getGeneratedImage(row.image_id) : null;
  const sourceImage = !image && row.image_id ? getSourceImage(row.image_id) : null;
  const shouldAttachTaskImages =
    !image && row.role === "assistant" && row.task_id
      ? getGenerationTask(row.task_id)?.status === "succeeded"
      : false;
  const taskImages =
    shouldAttachTaskImages && row.task_id
      ? getTaskImages(row.task_id).map((item) => toPublicImage({ ...item, template_name: null }))
      : [];
  const images = image ? [toPublicImage({ ...image, template_name: null })] : taskImages;
  return {
    id: row.id,
    role: row.role,
    content: row.content,
    taskId: row.task_id,
    imageId: row.image_id,
    image: images[0] ?? null,
    images,
    sourceImage: sourceImage ? toPublicSourceImage(sourceImage) : null,
    createdAt: row.created_at,
  };
}

export function toPublicSourceImage(row: SourceImageRow): PublicSourceImage {
  return {
    id: row.id,
    url: imagePublicUrl(row.file_path),
    width: row.width,
    height: row.height,
    originalName: row.original_name,
    mimeType: row.mime_type,
    createdAt: row.created_at,
  };
}

export function toPublicImage(
  row: GeneratedImageRow & {
    template_name?: string | null;
    model_id?: string | null;
    model_name?: string | null;
    task_size?: string;
    task_resolution?: string | null;
    task_quality?: string | null;
    task_credits?: number | null;
    user_id?: string | null;
    user_name?: string | null;
    user_email?: string | null;
  },
): PublicImage {
  const fallback = row.model_id === undefined || row.task_size === undefined ? getGenerationTask(row.task_id) : null;
  const model = row.model_id === undefined ? fallback : row;
  return {
    id: row.id,
    taskId: row.task_id,
    userId: row.user_id ?? null,
    userName: row.user_name ?? null,
    userEmail: row.user_email ?? null,
    url: imagePublicUrl(row.file_path),
    width: row.width,
    height: row.height,
    prompt: row.prompt,
    mode: row.mode,
    templateId: row.template_id,
    templateName: row.template_name ?? null,
    modelId: model?.model_id ?? null,
    modelName: getCatalogModelLabel(model?.model_id) ?? model?.model_name ?? null,
    pixelWidth: row.pixel_width ?? null,
    pixelHeight: row.pixel_height ?? null,
    size: row.task_size ?? fallback?.size ?? "auto",
    resolution: (row.task_size === undefined ? fallback?.resolution : row.task_resolution) ?? "auto",
    quality: (row.task_size === undefined ? fallback?.quality : row.task_quality) ?? null,
    taskCredits: (row.task_size === undefined ? fallback?.credits_charged : row.task_credits) || null,
    createdAt: row.created_at,
  };
}

export function toPublicTemplate(row: TemplateRow): PublicTemplate {
  return {
    id: row.id,
    ownerUserId: row.owner_user_id,
    scope: row.owner_user_id ? "user" : "platform",
    name: row.name,
    category: row.category,
    description: row.description,
    defaultPrompt: row.default_prompt,
    defaultNegativePrompt: row.default_negative_prompt,
    defaultSize: normalizeImageSizeOption(row.default_size),
    defaultReferenceStrength: row.default_reference_strength,
    defaultStyleStrength: row.default_style_strength,
    sourceImageId: row.source_image_id,
    templateVariables: parseTemplateVariables(row.template_variables),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function imagePublicUrl(filePath: string): string {
  return `${PUBLIC_FILE_PREFIX}/${filePath.split("/").map(encodeURIComponent).join("/")}`;
}

export function toPublicUserGroup(row: UserGroupWithStats): PublicUserGroup {
  return {
    id: row.id,
    name: row.name,
    monthlyQuota: row.monthly_quota,
    memberCount: row.member_count ?? undefined,
    activeMemberCount: row.active_member_count ?? undefined,
    monthUsed: row.month_used ?? undefined,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export function toPublicUser(row: UserRow): PublicUser {
  const group = row.group_id ? getUserGroup(row.group_id) : null;
  const funds = getUserFunds(row.id);
  return {
    id: row.id,
    email: row.email,
    name: row.name,
    role: row.role,
    status: row.status,
    groupId: row.group_id,
    groupName: group?.name ?? null,
    quotaOverride: row.monthly_quota,
    monthlyQuota: funds.monthlyAllowance,
    monthUsed: funds.allowanceUsed,
    creditBalance: funds.balance,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}
