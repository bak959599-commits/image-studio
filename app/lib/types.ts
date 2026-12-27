import type { GatewayModelMetadata } from "./gateway-metadata";
import type { ModelPrice, UsageRates } from "./pricing";
import type { CreditEntryType } from "./credit-ledger";
import type { ModelCapabilities, PublicModelCapabilities } from "./model-capabilities";

export const generationModes = ["text_to_image", "image_to_image", "edit_image"] as const;
export type GenerationMode = (typeof generationModes)[number];

export const taskStatuses = ["queued", "processing", "succeeded", "failed"] as const;
export type TaskStatus = (typeof taskStatuses)[number];

export const taskProgressStages = ["queued", "requesting", "generating", "saving", "completed", "failed", "canceled"] as const;
export type TaskProgressStage = (typeof taskProgressStages)[number];

export const templateCategories = ["use_case", "platform", "company"] as const;
export type TemplateCategory = (typeof templateCategories)[number];

export const templateScopes = ["platform", "user"] as const;
export type TemplateScope = (typeof templateScopes)[number];

export const templateVariableTypes = ["text", "textarea", "select"] as const;
export type TemplateVariableType = (typeof templateVariableTypes)[number];

export interface TemplateVariableOption {
  label: string;
  value: string;
}

export interface TemplateVariableDefinition {
  key: string;
  label: string;
  type: TemplateVariableType;
  required: boolean;
  placeholder: string | null;
  defaultValue: string | null;
  helperText: string | null;
  options: TemplateVariableOption[];
}

export const userRoles = ["admin", "member"] as const;
export type UserRole = (typeof userRoles)[number];

export const userStatuses = ["active", "disabled"] as const;
export type UserStatus = (typeof userStatuses)[number];

export const imageProviders = ["sub2api", "openai_oauth"] as const;
export type ImageProvider = (typeof imageProviders)[number];

export interface ImageProviderChannel {
  /** 由部署环境变量提供，地址和密钥不可在后台修改 */
  builtin?: boolean;
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  baseUrl: string;
  model: string;
  apiKey: string;
  createdAt: string;
  updatedAt: string;
}

export interface PublicImageProviderChannel {
  builtin: boolean;
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  baseUrl: string;
  model: string;
  apiKeyConfigured: boolean;
  createdAt: string;
  updatedAt: string;
}

/** 模型与渠道的绑定；upstreamModel 为空时使用模型自身的 API 名称 */
export interface ImageModelChannelBinding {
  channelId: string;
  upstreamModel: string | null;
}

export interface ImageModelRow {
  id: string;
  api_model: string;
  display_name: string;
  vendor: string;
  description: string;
  enabled: number;
  is_default: number;
  sort_order: number;
  cost_per_image: number;
  capabilities_json: string;
  gateway_json: string | null;
  gateway_channel_id: string | null;
  source_label: string | null;
  price_json: string | null;
  channels_json: string;
  created_at: string;
  updated_at: string;
}

export interface ImageModel {
  id: string;
  apiModel: string;
  displayName: string;
  vendor: string;
  description: string;
  enabled: boolean;
  isDefault: boolean;
  sortOrder: number;
  costPerImage: number;
  capabilities: ModelCapabilities;
  /** 空数组表示任意启用的渠道 */
  channels: ImageModelChannelBinding[];
  /** 上次同步时网关声明的元数据；手动添加或普通渠道导入的模型为 null */
  gateway: GatewayModelMetadata | null;
  /** 元数据来自哪个渠道；其中的上游价格只适用于这个渠道 */
  gatewayChannelId: string | null;
  price: ModelPrice;
  /** 管理员手动设置的来源标签；null 表示跟随渠道名称 */
  sourceLabel: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicImageModel {
  id: string;
  /** 展示用全名，已包含来源 */
  label: string;
  source: string;
  displayName: string;
  vendor: string;
  description: string;
  isDefault: boolean;
  price: ModelPrice;
  /** 只有按量计费的模型才有 */
  usageRates: UsageRates | null;
  capabilities: PublicModelCapabilities;
}

export type ImageModelCatalogStatus = "ready" | "no_channel" | "no_model";

export interface PublicImageModelCatalog {
  status: ImageModelCatalogStatus;
  models: PublicImageModel[];
  promptOptimizerEnabled: boolean;
  maxUploadMb: number;
}

/** 渠道 /models 返回的单个条目，供管理员勾选导入 */
export interface DiscoveredChannelModel {
  apiModel: string;
  exists: boolean;
  suggested: boolean;
  vendor: string;
  /** 命中的内置能力预设；null 表示使用保守默认值 */
  presetId: string | null;
  retires: string | null;
  /** 已存在的模型与网关元数据不一致时给出；recommended 表示网关信息有更新，而不是管理员改过 */
  refresh: { fields: string[]; recommended: boolean } | null;
}

/** model_info: 使用网关 /model/info 的元数据；models: 只有模型名，能力来自名称预设 */
export type ChannelModelSource = "model_info" | "models";

export const imageConcurrencyLimits = {
  min: 1,
  max: 100,
} as const;

/** 后台“站点设置”里各项的范围，界面和接口都用它检查 */
export const siteSettingLimits = { title: 80, subtitle: 120, creditUnit: 10, usdCnyRate: { min: 0.1, max: 1000 }, priceMarkup: { min: 0.1, max: 100 }, retentionDays: 3650 } as const;

export type DbValue = string | number | null;

export interface GenerationTaskRow {
  id: string;
  user_id: string | null;
  conversation_id: string | null;
  mode: GenerationMode;
  status: TaskStatus;
  progress_stage: TaskProgressStage | null;
  prompt: string;
  fixed_prompt: string | null;
  prompt_suffix: string | null;
  negative_prompt: string | null;
  size: string;
  resolution: string | null;
  requested_size: string | null;
  quality: string | null;
  /** 按量计费时未取整 */
  credits_per_image: number | null;
  /** 创建时预扣的整数积分；早期任务为 null */
  credits_quoted: number | null;
  credits_surcharge: number | null;
  credits_charged: number | null;
  /** 按量计费的任务：创建时的 汇率 × 加价，每 1 美元成本收多少积分；其他计价方式为 null */
  credits_per_usd: number | null;
  /** 实际交付的张数；任务成功后才有值 */
  image_count: number | null;
  model_id: string | null;
  model_name: string | null;
  quantity: number;
  requested_concurrency: number | null;
  template_id: string | null;
  source_image_id: string | null;
  reference_image_id: string | null;
  reference_image_ids: string | null;
  reference_strength: number;
  style_strength: number;
  cost_estimate: number;
  error_message: string | null;
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
}

export interface GeneratedImageRow {
  id: string;
  task_id: string;
  file_path: string;
  width: number;
  height: number;
  pixel_width: number | null;
  pixel_height: number | null;
  prompt: string;
  mode: GenerationMode;
  template_id: string | null;
  created_at: string;
}

export interface SourceImageRow {
  id: string;
  user_id: string | null;
  file_path: string;
  width: number;
  height: number;
  original_name: string | null;
  mime_type: string | null;
  created_at: string;
}

export interface CanvasProjectRow {
  id: string;
  user_id: string | null;
  name: string;
  snapshot_json: string;
  version: string | null;
  snapshot_format: number | null;
  created_at: string;
  updated_at: string;
}

export interface TemplateRow {
  id: string;
  owner_user_id: string | null;
  name: string;
  category: TemplateCategory;
  description: string | null;
  default_prompt: string;
  default_negative_prompt: string | null;
  default_size: string;
  default_reference_strength: number;
  default_style_strength: number;
  source_image_id: string | null;
  template_variables: string | null;
  created_at: string;
  updated_at: string;
}

export interface ConversationRow {
  id: string;
  user_id: string | null;
  title: string;
  fixed_prompt_enabled: number;
  fixed_prompt: string | null;
  created_at: string;
  updated_at: string;
}

export interface ConversationMessageRow {
  id: string;
  conversation_id: string;
  role: "user" | "assistant";
  content: string;
  task_id: string | null;
  image_id: string | null;
  created_at: string;
}

export interface UserGroupRow {
  id: string;
  name: string;
  monthly_quota: number;
  created_at: string;
  updated_at: string;
}

export interface UserRow {
  id: string;
  email: string;
  name: string;
  password_hash: string;
  /** 何时获得管理员权限；首个账号和升级前已有的管理员为 null */
  admin_since: string | null;
  role: UserRole;
  status: UserStatus;
  group_id: string | null;
  monthly_quota: number | null;
  credit_balance: number;
  created_at: string;
  updated_at: string;
}

export interface SessionRow {
  id: string;
  user_id: string;
  token_hash: string;
  expires_at: string;
  created_at: string;
}

export type OpenAIOAuthAccountStatus = "active" | "error" | "disabled";

export interface OpenAIOAuthAccountRow {
  id: string;
  email: string | null;
  account_id: string | null;
  user_id: string | null;
  organization_id: string | null;
  plan_type: string | null;
  client_id: string;
  access_token_ciphertext: string;
  refresh_token_ciphertext: string;
  expires_at: string;
  status: OpenAIOAuthAccountStatus;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface OpenAIOAuthSessionRow {
  id: string;
  state: string;
  code_verifier: string;
  redirect_uri: string;
  client_id: string;
  expires_at: string;
  created_at: string;
}

export interface PublicOpenAIOAuthAccount {
  id: string;
  email: string | null;
  accountId: string | null;
  userId: string | null;
  organizationId: string | null;
  planType: string | null;
  clientId: string;
  expiresAt: string;
  status: OpenAIOAuthAccountStatus;
  lastError: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PublicImage {
  id: string;
  taskId: string;
  userId: string | null;
  userName: string | null;
  userEmail: string | null;
  url: string;
  width: number;
  height: number;
  prompt: string;
  mode: GenerationMode;
  templateId: string | null;
  templateName: string | null;
  modelId: string | null;
  modelName: string | null;
  /** 实际输出像素；旧图片未记录 */
  pixelWidth: number | null;
  pixelHeight: number | null;
  /** 生成时的参数，用于再次生成 */
  size: string;
  resolution: string;
  quality: string | null;
  /** 所属任务实际消耗的积分（整个任务，不是单张）；未收费时为 null */
  taskCredits: number | null;
  createdAt: string;
}

export interface PublicSourceImage {
  id: string;
  url: string;
  width: number;
  height: number;
  originalName: string | null;
  mimeType: string | null;
  createdAt: string;
}

export interface PublicCanvasProject {
  id: string;
  /** 读取时登录的用户，没有画布时也有。保存时原样传回，服务器据此发现同一个浏览器换了账号 */
  ownerId: string;
  name: string;
  /** 有版本而内容是 null，说明存着的内容已经损坏，不是空白画布 */
  snapshot: unknown | null;
  /** 每次保存都换一个新的，保存时原样传回；null 表示还没有画布。只能比较是否相等 */
  version: string | null;
  /** 内容用的是哪一版格式，由页面写明，服务器不解释；null 表示还没有画布，或是旧 tldraw 页面存的 */
  format: number | null;
  updatedAt: string;
}

export interface PublicTask {
  id: string;
  userId: string | null;
  conversationId: string | null;
  mode: GenerationMode;
  status: TaskStatus;
  progressStage: TaskProgressStage | null;
  prompt: string;
  fixedPrompt: string | null;
  promptSuffix: string | null;
  negativePrompt: string | null;
  size: string;
  resolution: string;
  requestedSize: string | null;
  creditsCharged: number | null;
  /** 确认提交时的报价，也是最多会收取的积分 */
  creditsQuoted: number | null;
  /** 完成后按实际用量结算，实际消耗可能低于报价 */
  usagePriced: boolean;
  quality: string | null;
  modelId: string | null;
  modelName: string | null;
  quantity: number;
  requestedConcurrency: number | null;
  templateId: string | null;
  sourceImageId: string | null;
  referenceImageId: string | null;
  referenceImage: PublicSourceImage | null;
  referenceImages: PublicSourceImage[];
  referenceStrength: number;
  styleStrength: number;
  costEstimate: number;
  errorMessage: string | null;
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
  images?: PublicImage[];
}

export interface PublicConversationMessage {
  id: string;
  role: "user" | "assistant";
  content: string;
  taskId: string | null;
  imageId: string | null;
  image: PublicImage | null;
  images: PublicImage[];
  sourceImage: PublicSourceImage | null;
  createdAt: string;
}

export interface PublicConversation {
  id: string;
  userId: string | null;
  title: string;
  fixedPromptEnabled: boolean;
  fixedPrompt: string | null;
  createdAt: string;
  updatedAt: string;
  latestTask: PublicTask | null;
  latestImage: PublicImage | null;
  messages?: PublicConversationMessage[];
  tasks?: PublicTask[];
}

export interface PublicUserGroup {
  id: string;
  name: string;
  monthlyQuota: number;
  memberCount?: number;
  activeMemberCount?: number;
  monthUsed?: number;
  createdAt: string;
  updatedAt: string;
}

export interface PublicUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  status: UserStatus;
  groupId: string | null;
  groupName: string | null;
  quotaOverride: number | null;
  /** 每月积分额度；null 表示不限 */
  monthlyQuota: number | null;
  /** 本月已用的额度积分 */
  monthUsed: number;
  /** 不过期的余额积分 */
  creditBalance: number;
  createdAt: string;
  updatedAt: string;
}

export interface AdminUserListSummary {
  total: number;
  active: number;
  disabled: number;
  admin: number;
  member: number;
}

export interface AdminUserPagination {
  page: number;
  pageSize: number;
  total: number;
  totalPages: number;
}

export interface CurrentUser {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  groupId: string | null;
  groupName: string | null;
  /** 每月积分额度；null 表示不限 */
  monthlyQuota: number | null;
  /** 本月已用的额度积分 */
  monthUsed: number;
  /** 不过期的余额积分 */
  creditBalance: number;
}

export interface PublicTemplate {
  id: string;
  ownerUserId: string | null;
  scope: TemplateScope;
  name: string;
  category: TemplateCategory;
  description: string | null;
  defaultPrompt: string;
  defaultNegativePrompt: string | null;
  defaultSize: string;
  defaultReferenceStrength: number;
  defaultStyleStrength: number;
  sourceImageId: string | null;
  templateVariables: TemplateVariableDefinition[];
  createdAt: string;
  updatedAt: string;
}

export interface FinanceSummary {
  /** 净消耗积分（已扣除退款） */
  credits: number;
  allowanceCredits: number;
  balanceCredits: number;
  /** 上游成本：有真实数据时用真实数据，否则按单张成本估算 */
  upstreamCostUsd: number;
  /** 按量计费的成功任务数；其中实际成本超过预计、因此少收的任务数和积分 */
  usageTasks: number;
  cappedTasks: number;
  shortfallCredits: number;
  /** 其中有真实成本数据的成功任务数 / 成功任务总数 */
  measuredTasks: number;
  succeededTasks: number;
}

export interface ModelFinance {
  name: string;
  tasks: number;
  images: number;
  credits: number;
  upstreamCostUsd: number;
  /** 图生图时平均每张参考图的上游输入 token，用于校准参考图附加费；没有数据时为 null */
  tokensPerReference: number | null;
}

export interface PublicCreditEntry {
  id: string;
  type: CreditEntryType;
  credits: number;
  allowanceDelta: number;
  balanceDelta: number;
  balanceAfter: number;
  note: string;
  taskId: string | null;
  /** 自助充值到账的流水：对应的订单号 */
  rechargeOrderNo: string | null;
  /** 兑换卡密到账的流水：对应的卡密 id，不是卡密本身 */
  redeemCodeId: string | null;
  modelName: string | null;
  images: number | null;
  /** 以下四项属于流水对应的任务，用于核对报价、成本和实收；没有任务或没有记录时为 null */
  taskQuoted: number | null;
  taskCharged: number | null;
  usagePriced: boolean;
  /** 上游实际成本，只有管理员能看到 */
  upstreamCostUsd: number | null;
  createdAt: string;
  userId: string;
  userName: string | null;
  userEmail: string | null;
  actorName: string | null;
}

export interface CreditSettings {
  creditUnit: string;
  creditShowYuan: boolean;
}

export interface AdminStats {
  finance: { today: FinanceSummary; week: FinanceSummary; month: FinanceSummary; models: ModelFinance[]; usdCnyRate: number };
  today: {
    totalTasks: number;
    succeededTasks: number;
    failedTasks: number;
    totalImages: number;
    estimatedCost: number;
  };
  week: {
    totalTasks: number;
    succeededTasks: number;
    failedTasks: number;
    totalImages: number;
    estimatedCost: number;
  };
  popularTemplates: Array<{
    templateId: string;
    name: string;
    count: number;
  }>;
  health: {
    provider: ImageProvider;
    baseUrl: string;
    imageModel: string;
    imageConcurrency: number;
    timeoutStreak: number;
    autoDegradedAt: string | null;
    averageDurationSeconds: number | null;
    failureRate: number;
    availabilityRate: number;
    weekTimeoutTasks: number;
  };
  topErrors: Array<{
    message: string;
    count: number;
  }>;
  userSuccessRanking: Array<{
    userId: string | null;
    name: string;
    totalTasks: number;
    succeededTasks: number;
    successRate: number;
  }>;
  groupUsage: Array<{
    groupId: string | null;
    name: string;
    used: number;
    quota: number | null;
  }>;
}

export interface PublicAdminSettings {
  imageProvider: ImageProvider;
  sub2apiApiKeyConfigured: boolean;
  sub2apiBaseUrl: string;
  imageProviderChannels: PublicImageProviderChannel[];
  openaiOAuthProxyConfigured: boolean;
  openaiOAuthProxyDisplay: string | null;
  imageModel: string;
  imageConcurrency: number;
  imageRetentionDays: number;
  creditUnit: string;
  creditShowYuan: boolean;
  usdCnyRate: number;
  priceMarkup: number;
  promptOptimizerModel: string;
  promptOptimizerEnabled: boolean;
  siteTitle: string;
  siteSubtitle: string;
  registrationEnabled: boolean;
  registrationDefaultGroupId: string;
  registrationDefaultQuota: number;
}

export interface SystemUpdateInfo {
  enabled: boolean;
  currentVersion: string;
  latestVersion: string | null;
  latestTag: string | null;
  publishedAt: string | null;
  releaseNotesUrl: string | null;
  releaseName: string | null;
  updateAvailable: boolean;
  updateCheckUrl: string | null;
  updateRepo: string | null;
  updateCommand: string;
  checkedAt: string;
}

export type WebUpdateStatus = "idle" | "running" | "succeeded" | "failed";

export interface WebUpdateTask {
  status: WebUpdateStatus;
  enabled: boolean;
  enabledReason: string | null;
  startedAt: string | null;
  finishedAt: string | null;
  logs: string[];
  error: string | null;
  exitCode: number | null;
  scriptPath: string;
}
