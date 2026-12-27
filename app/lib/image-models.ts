// 图片模型目录：持久化、旧版单模型迁移、渠道绑定解析。
import { appConfig } from "./config";
import { createId, getAppSetting, getCatalogModelLabel, getCreditSettings, getDb, getImageProviderChannels, getRuntimeImageSettings, isBuiltinChannelUntouched, nowIso, setAppSetting } from "./db";
import { applyGatewayMetadata, describeGatewayChanges } from "./gateway-metadata";
import type { GatewayModelMetadata } from "./gateway-metadata";
import type { ChannelModel } from "./channel-models";
import { normalizeCapabilities, toPublicCapabilities } from "./model-capabilities";
import { modelSource } from "./model-source";
import { displayNameForModel, resolveModelPreset } from "./model-presets";
import { creditsPerUsd, derivedCredits, normalizePrice, quotePrice, suggestPrice, supportsUsagePricing, usageRates } from "./pricing";
import type { ModelPrice, PriceRequest } from "./pricing";
import type {
  GenerationTaskRow,
  ImageModel,
  ImageModelChannelBinding,
  ImageModelCatalogStatus,
  ImageModelRow,
  ImageProviderChannel,
  PublicImageModel,
} from "./types";

export const channelNotConfiguredMessage = "未配置渠道：请管理员先在后台「模型与接口」中添加图片模型渠道";
export const modelNotConfiguredMessage = "未配置可用模型：请管理员先在后台「模型与接口」中添加或同步图片模型";

const openAIOAuthModelPattern = /gpt-image|chatgpt-image/i;
const openAIOAuthVirtualModelId = "builtin_openai_oauth";

export class ImageModelError extends Error {
  status: number;

  constructor(message: string, status = 400) {
    super(message);
    this.status = status;
  }
}

export interface ImageModelInput {
  apiModel: string;
  displayName: string;
  vendor: string;
  description: string;
  enabled: boolean;
  isDefault: boolean;
  costPerImage: number;
  capabilities: unknown;
  channels: ImageModelChannelBinding[];
  gateway?: GatewayModelMetadata | null;
  gatewayChannelId?: string | null;
  sourceLabel?: string | null;
  /** 不传时按成本 × 汇率 × 加价自动定价 */
  price?: ModelPrice;
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return null;
  }
}

function toImageModel(row: ImageModelRow): ImageModel {
  const channels = parseJson(row.channels_json);
  return {
    id: row.id,
    apiModel: row.api_model,
    displayName: row.display_name,
    vendor: row.vendor,
    description: row.description,
    enabled: row.enabled === 1,
    isDefault: row.is_default === 1,
    sortOrder: row.sort_order,
    costPerImage: row.cost_per_image,
    capabilities: normalizeCapabilities(parseJson(row.capabilities_json)),
    channels: Array.isArray(channels) ? (channels as ImageModelChannelBinding[]) : [],
    sourceLabel: row.source_label,
    price: normalizePrice(row.price_json ? parseJson(row.price_json) : null, derivedCredits(row.cost_per_image, getCreditSettings().usdCnyRate)),
    gateway: row.gateway_json ? (parseJson(row.gateway_json) as GatewayModelMetadata | null) : null,
    gatewayChannelId: row.gateway_channel_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function transaction<T>(run: () => T): T {
  const database = getDb();
  database.exec("BEGIN IMMEDIATE");
  try {
    const result = run();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function suggestedPriceFor(
  model: Pick<ImageModelInput, "capabilities" | "gateway" | "costPerImage" | "price">,
): ModelPrice {
  return suggestPrice(
    normalizeCapabilities(model.capabilities),
    model.gateway?.pricing,
    model.costPerImage,
    getCreditSettings(),
    model.price?.referenceSurcharge,
  );
}

function insertModel(input: ImageModelInput, sortOrder: number): string {
  const id = createId("mdl");
  const now = nowIso();
  getDb()
    .prepare(
      `
      INSERT INTO image_models (
        id, api_model, display_name, vendor, description, enabled, is_default, sort_order,
        cost_per_image, capabilities_json, channels_json, gateway_json, gateway_channel_id, source_label, price_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `,
    )
    .run(
      id,
      input.apiModel,
      input.displayName,
      input.vendor,
      input.description,
      input.enabled ? 1 : 0,
      input.isDefault ? 1 : 0,
      sortOrder,
      input.costPerImage,
      JSON.stringify(normalizeCapabilities(input.capabilities)),
      JSON.stringify(input.channels),
      input.gateway ? JSON.stringify(input.gateway) : null,
      input.gatewayChannelId ?? null,
      input.sourceLabel || null,
      JSON.stringify(input.price ?? suggestedPriceFor(input)),
      now,
      now,
    );
  return id;
}

/**
 * 旧版只有一个全局图片模型，把它迁移为目录里的第一项。
 * 全新安装没有任何旧配置时不写入，避免出现渠道里并不存在的模型。
 * 只执行一次；管理员之后删光模型也不会被重新写回。
 */
function migrateLegacyModel(): void {
  if (getAppSetting("image_models_initialized")) {
    return;
  }

  transaction(() => {
    if (getAppSetting("image_models_initialized")) {
      return; // 应用与 worker 可能同时启动
    }
    const allChannels = getImageProviderChannels();
    const adminChannels = allChannels.filter((channel) => !channel.builtin);
    // 旧模型只属于升级前已有的渠道，不自动交给新出现的内置渠道。
    const excludeBuiltin = adminChannels.length > 0 && isBuiltinChannelUntouched();
    const channels = excludeBuiltin ? adminChannels : allChannels;
    const channelModels = channels.filter((channel) => channel.model);
    const hasTasks = getDb().prepare("SELECT 1 FROM generation_tasks LIMIT 1").get() !== undefined;
    const isLegacyInstall =
      appConfig.imageModelConfigured ||
      Boolean(process.env.SUB2API_API_KEY) ||
      Boolean(getAppSetting("image_model")) ||
      channelModels.length > 0 ||
      hasTasks;
    if (!isLegacyInstall) {
      return;
    }

    const primary = channelModels.find((channel) => channel.enabled) ?? channelModels[0];
    const apiModel = primary?.model || getAppSetting("image_model") || appConfig.imageModel;
    // 旧版每个渠道可以有自己的模型名；不一致时保留为逐渠道的上游模型名。
    const mixedNames = channelModels.some((channel) => channel.model !== apiModel);
    const preset = resolveModelPreset(apiModel);
    insertModel(
      {
        apiModel,
        displayName: displayNameForModel(apiModel),
        vendor: preset.vendor,
        description: preset.description,
        enabled: true,
        isDefault: true,
        costPerImage: appConfig.costPerImage,
        // 与旧版请求保持一致：每次请求一张，多张参考图重复使用 image 字段。
        capabilities: {
          ...preset.capabilities,
          maxN: 1,
          referenceImageField: "image",
          ...(/gpt-image/i.test(apiModel)
            ? { sizeMode: "openai", sizes: ["1024x1024", "1536x1024", "1024x1536"], resolutions: undefined, customSize: undefined }
            : {}),
        },
        channels: mixedNames || excludeBuiltin
          ? channels.map((channel) => ({
              channelId: channel.id,
              upstreamModel: channel.model && channel.model !== apiModel ? channel.model : null,
            }))
          : [],
      },
      0,
    );
    setAppSetting("image_models_initialized", "true");
  });
}

export function listImageModels(): ImageModel[] {
  migrateLegacyModel();
  const rows = getDb()
    .prepare("SELECT * FROM image_models ORDER BY sort_order ASC, created_at ASC, id ASC")
    .all() as unknown as ImageModelRow[];
  return rows.map(toImageModel);
}

export function getImageModel(id: string): ImageModel | null {
  const row = getDb().prepare("SELECT * FROM image_models WHERE id = ? LIMIT 1").get(id) as unknown as
    | ImageModelRow
    | undefined;
  return row ? toImageModel(row) : null;
}

function requireImageModel(id: string): ImageModel {
  const model = getImageModel(id);
  if (!model) {
    throw new ImageModelError("模型不存在", 404);
  }
  return model;
}

/** 保证最多一个默认模型，且默认模型一定是启用状态 */
function normalizeDefaultModel(preferredId?: string): void {
  const database = getDb();
  const row = database
    .prepare("SELECT id FROM image_models WHERE enabled = 1 ORDER BY (id = ?) DESC, is_default DESC, sort_order ASC, created_at ASC LIMIT 1")
    .get(preferredId ?? "") as { id: string } | undefined;
  database.prepare("UPDATE image_models SET is_default = CASE WHEN id = ? THEN 1 ELSE 0 END").run(row?.id ?? "");
}

export function createImageModels(inputs: ImageModelInput[]): ImageModel[] {
  listImageModels(); // 先完成旧模型迁移，保证排序
  const ids = transaction(() => {
    inputs.forEach(assertUsagePricing);
    const last = getDb().prepare("SELECT COALESCE(MAX(sort_order), -1) AS value FROM image_models").get() as { value: number };
    const created = inputs.map((input, index) => insertModel(input, last.value + 1 + index));
    const preferred = inputs.findIndex((input) => input.isDefault && input.enabled);
    normalizeDefaultModel(preferred >= 0 ? created[preferred] : undefined);
    setAppSetting("image_models_initialized", "true");
    return created;
  });
  return ids.map(requireImageModel);
}

function writeModel(model: ImageModel): void {
  getDb()
    .prepare(
      `
      UPDATE image_models
      SET api_model = ?, display_name = ?, vendor = ?, description = ?, enabled = ?, is_default = ?,
        cost_per_image = ?, capabilities_json = ?, channels_json = ?, gateway_json = ?, gateway_channel_id = ?, source_label = ?, price_json = ?, updated_at = ?
      WHERE id = ?
    `,
    )
    .run(
      model.apiModel,
      model.displayName,
      model.vendor,
      model.description,
      model.enabled ? 1 : 0,
      model.isDefault ? 1 : 0,
      model.costPerImage,
      JSON.stringify(normalizeCapabilities(model.capabilities)),
      JSON.stringify(model.channels),
      model.gateway ? JSON.stringify(model.gateway) : null,
      model.gatewayChannelId,
      model.sourceLabel || null,
      JSON.stringify(model.price),
      nowIso(),
      model.id,
    );
}

interface BulkPriceOptions {
  /** 逐个按各自的成本重新定价；计价方式不变 */
  autoPrice?: boolean;
  /** 切换为按量计费，或切换回各自原来的统一价 / 定价表；价格本身不变 */
  usagePricing?: boolean;
}

/** 按量计费的前提是渠道公布了公式：没有时用户根本无法报价，因此不允许保存 */
function assertUsagePricing(model: Pick<ImageModelInput, "capabilities" | "displayName" | "gateway" | "gatewayChannelId" | "price">): void {
  const supported = model.gatewayChannelId && supportsUsagePricing(normalizeCapabilities(model.capabilities), model.gateway?.pricing);
  if (model.price?.usage && !supported) {
    throw new ImageModelError(`模型「${model.displayName}」没有用量计价数据，请先从渠道同步并刷新这个模型`);
  }
}

/** 对多个模型应用同样的修改；任何一个不存在或不能按要求计价，则全部不生效 */
export function updateImageModels(
  ids: string[],
  patch: Partial<ImageModelInput>,
  { autoPrice = false, usagePricing }: BulkPriceOptions = {},
): ImageModel[] {
  const uniqueIds = [...new Set(ids)];
  transaction(() => {
    for (const id of uniqueIds) {
      const next = { ...requireImageModel(id), ...patch } as ImageModel;
      const price = {
        ...(autoPrice ? suggestedPriceFor(next) : next.price),
        usage: usagePricing ?? next.price.usage,
      };
      // 只在改动价格时检查：渠道撤下公式后，仍要能刷新元数据或停用模型
      if (patch.price || usagePricing) {
        assertUsagePricing({ ...next, price });
      }
      writeModel({ ...next, price });
    }
    normalizeDefaultModel(patch.isDefault ? uniqueIds[0] : undefined);
  });
  return uniqueIds.map(requireImageModel);
}

export function updateImageModel(id: string, patch: Partial<ImageModelInput>): ImageModel {
  return updateImageModels([id], patch)[0];
}

export function deleteImageModel(id: string): void {
  requireImageModel(id);
  transaction(() => {
    getDb().prepare("DELETE FROM image_models WHERE id = ?").run(id);
    normalizeDefaultModel();
  });
}

export function reorderImageModels(ids: string[]): ImageModel[] {
  const existing = listImageModels().map((model) => model.id);
  const ordered = [...new Set(ids)].filter((id) => existing.includes(id));
  const complete = [...ordered, ...existing.filter((id) => !ordered.includes(id))];
  transaction(() => {
    const statement = getDb().prepare("UPDATE image_models SET sort_order = ? WHERE id = ?");
    complete.forEach((id, index) => statement.run(index, id));
  });
  return listImageModels();
}

export interface ModelChannelCandidate {
  channel: ImageProviderChannel;
  /** 发给该渠道的模型名 */
  model: string;
}

function usableChannels(): ImageProviderChannel[] {
  return getImageProviderChannels().filter((channel) => channel.enabled && channel.apiKey && channel.baseUrl);
}

/** 能够服务该模型的渠道，按优先级排序（失败时依次切换） */
export function channelCandidatesForModel(
  model: Pick<ImageModel, "apiModel" | "channels">,
  channels: ImageProviderChannel[] = usableChannels(),
): ModelChannelCandidate[] {
  if (model.channels.length === 0) {
    return channels.map((channel) => ({ channel, model: model.apiModel }));
  }
  const bindings = new Map(model.channels.map((binding) => [binding.channelId, binding]));
  return channels.flatMap((channel) => {
    const binding = bindings.get(channel.id);
    return binding ? [{ channel, model: binding.upstreamModel || model.apiModel }] : [];
  });
}

function virtualOpenAIOAuthModel(): ImageModel {
  const preset = resolveModelPreset("gpt-image");
  return {
    id: openAIOAuthVirtualModelId,
    apiModel: appConfig.imageModel,
    displayName: appConfig.imageModel,
    vendor: preset.vendor,
    description: preset.description,
    enabled: true,
    isDefault: true,
    sortOrder: 0,
    costPerImage: appConfig.costPerImage,
    capabilities: { ...preset.capabilities, qualities: [], maxN: 1 },
    channels: [],
    gateway: null,
    gatewayChannelId: null,
    sourceLabel: null,
    price: normalizePrice(null, derivedCredits(appConfig.costPerImage, getCreditSettings().usdCnyRate)),
    createdAt: nowIso(),
    updatedAt: nowIso(),
  };
}

/** 当前真正可以用于生成的模型 */
export function getAvailableImageModels(): { status: ImageModelCatalogStatus; models: ImageModel[] } {
  const enabled = listImageModels().filter((model) => model.enabled);
  if (getRuntimeImageSettings().imageProvider === "openai_oauth") {
    // OAuth 桥接只支持 GPT Image，且不接收 quality。
    const models = enabled
      .filter((model) => openAIOAuthModelPattern.test(model.apiModel))
      .map((model) => ({ ...model, capabilities: { ...model.capabilities, qualities: [], maxN: 1 } }));
    return { status: "ready", models: models.length > 0 ? models : [virtualOpenAIOAuthModel()] };
  }

  const channels = usableChannels();
  if (channels.length === 0) {
    return { status: "no_channel", models: [] };
  }
  const models = enabled.filter((model) => channelCandidatesForModel(model, channels).length > 0);
  return { status: models.length > 0 ? "ready" : "no_model", models };
}

/** 解析用户选择的模型；未指定时使用默认模型 */
export function resolveRequestedModel(modelId: string | null): ImageModel {
  const { status, models } = getAvailableImageModels();
  if (status === "no_channel") {
    throw new ImageModelError(channelNotConfiguredMessage, 503);
  }
  if (status === "no_model") {
    throw new ImageModelError(modelNotConfiguredMessage, 503);
  }
  const model = modelId
    ? models.find((item) => item.id === modelId)
    : models.find((item) => item.isDefault) ?? models[0];
  if (!model) {
    throw new ImageModelError("所选模型不存在或已停用，请重新选择模型", 400);
  }
  return model;
}

/** worker 使用：升级前排队的旧任务没有 model_id，按默认模型处理 */
export function resolveTaskModel(task: Pick<GenerationTaskRow, "model_id">): ImageModel {
  return resolveRequestedModel(task.model_id);
}

/** 用户看到的模型名称，包含来源 */
export function imageModelLabel(model: ImageModel): string {
  return getCatalogModelLabel(model.id) ?? [model.displayName, model.vendor].filter(Boolean).join(" · ");
}

export function toPublicImageModel(model: ImageModel, channels = getImageProviderChannels()): PublicImageModel {
  return {
    id: model.id,
    label: imageModelLabel(model),
    source: modelSource(model, channels),
    displayName: model.displayName,
    vendor: model.vendor,
    description: model.description,
    isDefault: model.isDefault,
    price: model.price,
    usageRates: model.price.usage ? usageRates(model.gateway?.pricing, getCreditSettings()) : null,
    capabilities: toPublicCapabilities(model.capabilities),
  };
}

/** 服务端报价，以及随任务保存的计价字段。汇率和加价在这里固定下来，之后修改不影响已确认的任务 */
export function quoteTask(model: ImageModel, request: PriceRequest) {
  const settings = getCreditSettings();
  const quote = quotePrice(model.price, model.capabilities, request, usageRates(model.gateway?.pricing, settings));
  if (quote.error !== null) {
    throw new ImageModelError(quote.error);
  }
  const rate = quote.usage ? creditsPerUsd(settings) : null;
  return {
    total: quote.total,
    fields: {
      creditsPerImage: quote.perImage,
      creditsSurcharge: quote.surcharge,
      creditsPerUsd: rate,
      // 上游没有返回成本时用于统计
      costPerImage: rate === null ? model.costPerImage : quote.perImage / rate,
    },
  };
}

function isGatewayImageModel(metadata: GatewayModelMetadata | null): boolean {
  return metadata?.mode === "image_generation";
}

/** 新模型：名称预设打底，再用网关元数据覆盖 */
function inputForChannelModel({ name, metadata }: ChannelModel): Omit<ImageModelInput, "channels"> {
  const preset = resolveModelPreset(name, isGatewayImageModel(metadata));
  // 网关别名为 "<provider>/<name>"，只去掉已由厂商标签表达的那一段。
  const displayName =
    metadata?.provider && name.startsWith(`${metadata.provider}/`)
      ? name.slice(metadata.provider.length + 1)
      : displayNameForModel(name);
  return {
    apiModel: name,
    displayName: displayName.slice(0, 80),
    vendor: metadata?.providerLabel ?? preset.vendor,
    description: preset.description,
    enabled: true,
    isDefault: false,
    costPerImage: appConfig.costPerImage,
    capabilities: metadata ? applyGatewayMetadata(preset.capabilities, preset.capabilities, metadata) : preset.capabilities,
    gateway: metadata,
  };
}

/** 刷新已有模型时只更新网关能说明的字段：厂商、图生图、尺寸规则、下线日期 */
function gatewayPatch(model: ImageModel, metadata: GatewayModelMetadata) {
  const preset = resolveModelPreset(model.apiModel, isGatewayImageModel(metadata));
  const capabilities = applyGatewayMetadata(model.capabilities, preset.capabilities, metadata);
  // 网关的画质列表没有变化时，保留管理员关掉的画质；否则只是更新价格也会把它们重新打开
  const sameQualities = JSON.stringify(model.gateway?.qualities ?? null) === JSON.stringify(metadata.qualities);
  return {
    vendor: metadata.providerLabel ?? model.vendor,
    capabilities: sameQualities ? { ...capabilities, qualities: model.capabilities.qualities } : capabilities,
    gateway: metadata,
  };
}

export function previewGatewayRefresh(
  model: ImageModel,
  metadata: GatewayModelMetadata | null,
): { fields: string[]; recommended: boolean } | null {
  if (!metadata) {
    return null;
  }
  const next = gatewayPatch(model, metadata);
  const fields = describeGatewayChanges(
    { ...model, retires: model.gateway?.retires ?? null, pricing: model.gateway?.pricing ?? null },
    { ...next, retires: metadata.retires, pricing: metadata.pricing },
  );
  return fields.length > 0
    ? { fields, recommended: JSON.stringify(model.gateway) !== JSON.stringify(metadata) }
    : null;
}

/** 对选中的已有模型应用网关元数据 */
export function refreshFromGateway(channelId: string, models: ChannelModel[]): number {
  const existing = listImageModels();
  let refreshed = 0;
  for (const { name, metadata } of models) {
    const model = existing.find((item) => modelServesName(item, channelId, name));
    if (model && metadata) {
      updateImageModel(model.id, { ...gatewayPatch(model, metadata), gatewayChannelId: channelId });
      refreshed += 1;
    }
  }
  return refreshed;
}

/** 导入渠道返回的模型；已存在的模型只补充渠道绑定，不覆盖管理员的配置 */
export function importChannelModels(channelId: string, models: ChannelModel[]): { imported: ImageModel[]; linked: number } {
  const existing = listImageModels();
  const binding: ImageModelChannelBinding = { channelId, upstreamModel: null };
  const inputs = new Map<string, ImageModelInput>();
  let linked = 0;

  for (const channelModel of models) {
    const match = existing.find((model) => modelServesName(model, channelId, channelModel.name));
    if (match) {
      if (match.channels.length > 0 && !match.channels.some((item) => item.channelId === channelId)) {
        updateImageModel(match.id, { channels: [...match.channels, binding] });
        linked += 1;
      }
      continue;
    }
    inputs.set(channelModel.name, {
      ...inputForChannelModel(channelModel),
      // 始终绑定来源渠道：以后新增的渠道不一定有这个模型。手动添加的模型仍可留空表示任意渠道。
      channels: [binding],
      gatewayChannelId: channelModel.metadata ? channelId : null,
    });
  }
  return { imported: inputs.size > 0 ? createImageModels([...inputs.values()]) : [], linked };
}

export function modelServesName(model: ImageModel, channelId: string, name: string): boolean {
  return (
    model.apiModel === name ||
    model.channels.some((item) => item.channelId === channelId && item.upstreamModel === name)
  );
}
