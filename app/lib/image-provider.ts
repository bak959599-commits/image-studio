import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import path from "node:path";
import { appConfig, IMAGE_USER_AGENT } from "./config";
import {
  getRuntimeImageSettings,
  getUsableOpenAIOAuthAccount,
  updateOpenAIOAuthAccountStatus,
  updateOpenAIOAuthAccountTokens,
} from "./db";
import { ChannelError, isRetryableChannelResponse } from "./channel-error";
import { channelCandidatesForModel, channelNotConfiguredMessage, resolveTaskModel } from "./image-models";
import { buildImagePrompt, buildImageRequestParams, planRequestBatch, staleTaskReason, taskModelSize, toFormFields } from "./image-request";
import {
  decodeOpenAIIdToken,
  decryptToken,
  encryptToken,
  refreshOpenAIOAuthToken,
  shouldRefreshOpenAIToken,
  tokenExpiresAt,
} from "./openai-oauth";
import { isPlainObject } from "./model-capabilities";
import type { ModelCapabilities } from "./model-capabilities";
import { usageCostUsd, usageTokens } from "./pricing";
import type { ImageUsage, UpstreamPricing, UsageTokens } from "./pricing";
import { extractOpenAIOAuthImagesFromResponsesStream } from "./openai-image-bridge";
import { formatModelError } from "./model-error";
import { fetchWithOptionalProxy } from "./proxy";
import type { GenerationTaskRow, ImageModel, ImageProvider, OpenAIOAuthAccountRow } from "./types";
import { assertSupportedImage, detectImageMime, readStorageFile } from "./storage";

interface ImageApiItem {
  b64_json?: string;
  url?: string;
  mimeType?: string | null;
}

interface ImageApiResponse {
  data?: ImageApiItem[];
}

const maxDownloadedImageBytes = 25 * 1024 * 1024;
const openAIChatGPTCodexResponsesUrl = "https://chatgpt.com/backend-api/codex/responses";
const openAICodexResponsesModel = "gpt-5.4-mini";
const openAICodexUserAgent = "codex_cli_rs/0.125.0";

interface ImageRequestSettings {
  provider: ImageProvider;
  channelId?: string;
  channelName?: string;
  baseUrl: string;
  bearerToken: string;
  /** 发给上游的模型名 */
  imageModel: string;
  capabilities: ModelCapabilities;
  imageConcurrency: number;
  openaiOAuthProxyUrl?: string;
  oauthAccountId?: string;
  chatGPTAccountId?: string | null;
  pricing?: UpstreamPricing | null;
  meter?: UpstreamMeter;
}

export interface MaterializedImage {
  bytes: Uint8Array;
  mimeType: string | null;
}

/** 累计一个任务的上游成本和 token 用量 */
export interface UpstreamMeter {
  /** 只要有一次成功响应缺少成本数据就为 null：部分金额会低估成本 */
  costUsd: number | null;
  tokens: UsageTokens | null;
  incomplete: boolean;
  /** 最近一次成功响应来自哪个渠道 */
  channel: { id: string; name: string } | null;
}

export interface GenerationResult {
  /** 至少一张，最多为任务请求的张数 */
  images: MaterializedImage[];
  /** 没有拿到全部图片的原因；全部拿到时为 null */
  shortfall: string | null;
}

export function createUpstreamMeter(): UpstreamMeter {
  return { costUsd: null, tokens: null, incomplete: false, channel: null };
}

function meterResponse(settings: ImageRequestSettings, headers: Headers, payload: unknown): void {
  const { meter, pricing } = settings;
  if (!meter) {
    return;
  }
  if (settings.channelId) {
    meter.channel = { id: settings.channelId, name: settings.channelName ?? "" };
  }
  const usage = isPlainObject(payload) && isPlainObject(payload.usage) ? (payload.usage as ImageUsage) : null;
  if (usage) {
    const next = usageTokens(usage);
    const current = meter.tokens ?? { textIn: 0, imageIn: 0, imageOut: 0 };
    meter.tokens = {
      textIn: current.textIn + next.textIn,
      imageIn: current.imageIn + next.imageIn,
      imageOut: current.imageOut + next.imageOut,
    };
  }
  // 只信任公布了价格的渠道：中转模型与官方同名时，网关会按官方标价报成本，与实际不符。
  // 0 或缺失表示未知，不是免费。
  const reported = Number(headers.get("x-litellm-response-cost") ?? Number.NaN);
  const cost = !pricing ? null : Number.isFinite(reported) && reported > 0 ? reported : usageCostUsd(usage, pricing);
  meter.incomplete ||= cost === null;
  meter.costUsd = meter.incomplete ? null : (meter.costUsd ?? 0) + (cost ?? 0);
}

export async function callImageModel(
  task: GenerationTaskRow,
  sourceImagePaths: string[],
  signal?: AbortSignal,
  meter?: UpstreamMeter,
): Promise<GenerationResult> {
  const model = resolveTaskModel(task);
  const stale = staleTaskReason(task, model.capabilities);
  if (stale) {
    throw new Error(stale);
  }
  const candidates = (await resolveImageProviderCandidates(model, signal)).map((settings) => ({
    ...settings,
    // 上游价格只属于公布它的渠道；同一模型换到其他渠道时成本未知。
    pricing: settings.channelId === model.gatewayChannelId ? model.gateway?.pricing ?? null : null,
    meter,
  }));
  // 跨渠道共享：已经生成（并计费）的图片会保留，切换渠道后只补剩余张数。
  const images: MaterializedImage[] = [];
  const failures: string[] = [];

  for (const settings of candidates) {
    try {
      await collectImages(task, sourceImagePaths, settings, images, signal);
      return { images, shortfall: null };
    } catch (error) {
      if (isAbortError(error) || signal?.aborted) {
        throw error;
      }
      failures.push(describeFailure(settings, error));
      const canTryNext = error instanceof ChannelError && error.retryable && settings !== candidates.at(-1);
      if (canTryNext) {
        continue;
      }
      // 前面渠道的错误往往才是真正原因，不能只报告最后一个。
      const failure = failures.length > 1 ? new Error(`已依次尝试 ${failures.length} 个渠道。${failures.join("；")}`) : error;
      if (images.length === 0) {
        throw failure;
      }
      // 已生成的图片上游已经计费：交付并按实际张数结算，而不是整个任务作废。
      return { images, shortfall: failure instanceof Error ? failure.message : String(failure) };
    }
  }

  throw new Error(channelNotConfiguredMessage);
}

function describeFailure(settings: ImageRequestSettings, error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  const name = settings.channelName ?? "模型渠道";
  return (message.startsWith(`${name}：`) ? message : `${name}：${message}`).slice(0, 400);
}

async function collectImages(
  task: GenerationTaskRow,
  sourceImagePaths: string[],
  settings: ImageRequestSettings,
  images: MaterializedImage[],
  signal?: AbortSignal,
): Promise<void> {
  const taskConcurrency = normalizeTaskImageConcurrency(task.requested_concurrency, settings.imageConcurrency);

  while (images.length < task.quantity) {
    const missing = task.quantity - images.length;
    const requests = await Promise.allSettled(
      planRequestBatch(missing, settings.capabilities.maxN, taskConcurrency).map(async (count) => {
        const result =
          task.mode === "text_to_image"
            ? await requestTextToImage(task, settings, count, signal)
            : await requestImageEdit(task, sourceImagePaths, settings, count, signal);
        // 供应商可能忽略 n 多返回图片：用户只确认了所选张数的价格，多出的丢弃，不交付也不收费。
        const items = normalizeImageItems(result).slice(0, missing);
        if (items.length === 0) {
          throw new Error("模型未返回图片数据");
        }
        return Promise.allSettled(items.map((item) => materializeImageItem(item, signal)));
      }),
    );

    const outcomes = requests.flatMap((request) => (request.status === "fulfilled" ? request.value : [request]));
    images.push(...outcomes.flatMap((outcome) => (outcome.status === "fulfilled" ? [outcome.value] : [])).slice(0, missing));
    const errors = outcomes.flatMap((outcome) => (outcome.status === "rejected" ? [outcome.reason as unknown] : []));
    if (errors.length > 0 && images.length < task.quantity) {
      // 只要有一个请求被明确拒绝，就不再切换渠道。
      throw errors.find((error) => !(error instanceof ChannelError && error.retryable)) ?? errors[0];
    }
  }
}

function normalizeTaskImageConcurrency(value: number | null, fallback: number): number {
  if (value === null || value === undefined) {
    return fallback;
  }
  return Math.min(Math.max(1, Math.floor(value)), Math.max(1, fallback));
}

async function resolveImageProviderCandidates(model: ImageModel, signal?: AbortSignal): Promise<ImageRequestSettings[]> {
  const settings = getRuntimeImageSettings();
  if (settings.imageProvider === "openai_oauth") {
    const account = getUsableOpenAIOAuthAccount();
    if (!account) {
      throw new Error("已选择 OpenAI OAuth 模式，但后台没有可用 OpenAI 账号");
    }
    const accessToken = await getFreshOpenAIAccessToken(account, settings.openaiOAuthProxyUrl, signal);
    return [{
      provider: "openai_oauth",
      channelId: account.id,
      channelName: account.email ?? "OpenAI OAuth",
      baseUrl: appConfig.openaiOAuthApiBaseUrl.replace(/\/+$/, ""),
      bearerToken: accessToken,
      imageModel: model.apiModel,
      capabilities: model.capabilities,
      imageConcurrency: settings.imageConcurrency,
      openaiOAuthProxyUrl: settings.openaiOAuthProxyUrl,
      oauthAccountId: account.id,
      chatGPTAccountId: account.account_id,
    }];
  }

  const candidates = channelCandidatesForModel(model);
  if (candidates.length === 0) {
    throw new Error(channelNotConfiguredMessage);
  }
  return candidates.map(({ channel, model: upstreamModel }) => ({
    provider: "sub2api" as const,
    channelId: channel.id,
    channelName: channel.name,
    baseUrl: channel.baseUrl.replace(/\/+$/, ""),
    bearerToken: channel.apiKey,
    imageModel: upstreamModel,
    capabilities: model.capabilities,
    imageConcurrency: settings.imageConcurrency,
  }));
}

async function getFreshOpenAIAccessToken(
  account: OpenAIOAuthAccountRow,
  proxyUrl?: string | null,
  signal?: AbortSignal,
): Promise<string> {
  if (!shouldRefreshOpenAIToken(account.expires_at)) {
    return decryptToken(account.access_token_ciphertext);
  }

  try {
    const currentRefreshToken = decryptToken(account.refresh_token_ciphertext);
    const refreshed = await refreshOpenAIOAuthToken({
      refreshToken: currentRefreshToken,
      clientId: account.client_id,
      proxyUrl,
      signal: requestSignal(signal),
    });
    const userInfo = decodeOpenAIIdToken(refreshed.id_token);
    const nextRefreshToken = refreshed.refresh_token || currentRefreshToken;
    updateOpenAIOAuthAccountTokens(account.id, {
      accessTokenCiphertext: encryptToken(refreshed.access_token),
      refreshTokenCiphertext: encryptToken(nextRefreshToken),
      expiresAt: tokenExpiresAt(refreshed.expires_in),
      email: userInfo.email,
      accountId: userInfo.accountId,
      userId: userInfo.userId,
      organizationId: userInfo.organizationId,
      planType: userInfo.planType,
    });
    return refreshed.access_token;
  } catch (error) {
    const message = error instanceof Error ? error.message : "OpenAI OAuth token refresh failed";
    updateOpenAIOAuthAccountStatus(account.id, "error", message);
    throw new Error(`OpenAI OAuth token 刷新失败：${message}`);
  }
}

async function requestTextToImage(
  task: GenerationTaskRow,
  settings: ImageRequestSettings,
  quantity: number,
  signal?: AbortSignal,
): Promise<unknown> {
  if (settings.provider === "openai_oauth") {
    return requestOpenAIOAuthImage(task, [], settings, signal);
  }

  const body = buildImageRequestParams(task, settings.imageModel, settings.capabilities, quantity);
  const response = await fetchFromChannel(settings, "/images/generations", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${settings.bearerToken}`,
      "Content-Type": "application/json",
      "User-Agent": IMAGE_USER_AGENT,
    },
    body: JSON.stringify(body),
    signal: requestSignal(signal),
  });

  return readModelResponse(response, "image generation failed", settings);
}

async function requestImageEdit(
  task: GenerationTaskRow,
  sourceImagePaths: string[],
  settings: ImageRequestSettings,
  quantity: number,
  signal?: AbortSignal,
): Promise<unknown> {
  if (settings.provider === "openai_oauth") {
    return requestOpenAIOAuthImage(task, sourceImagePaths, settings, signal);
  }

  if (sourceImagePaths.length === 0) {
    throw new Error("缺少参考图，无法调用图片编辑接口");
  }

  const form = new FormData();
  for (const [key, value] of toFormFields(
    buildImageRequestParams(task, settings.imageModel, settings.capabilities, quantity),
  )) {
    form.append(key, value);
  }
  const imageField = sourceImagePaths.length > 1 ? settings.capabilities.referenceImageField : "image";
  for (const sourceImagePath of sourceImagePaths) {
    const { bytes, mimeType } = await readStorageFile(sourceImagePath);
    const type = detectImageMime(bytes) ?? mimeType;
    form.append(imageField, new Blob([new Uint8Array(bytes)], { type }), path.basename(sourceImagePath));
  }

  const response = await fetchFromChannel(settings, "/images/edits", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${settings.bearerToken}`,
      "User-Agent": IMAGE_USER_AGENT,
    },
    body: form,
    signal: requestSignal(signal),
  });

  return readModelResponse(response, "image edit failed", settings);
}

async function requestOpenAIOAuthImage(
  task: GenerationTaskRow,
  sourceImagePaths: string[],
  settings: ImageRequestSettings,
  signal?: AbortSignal,
): Promise<ImageApiResponse> {
  const body = await buildOpenAIOAuthResponsesBody(task, sourceImagePaths, settings);
  const headers: Record<string, string> = {
    Authorization: `Bearer ${settings.bearerToken}`,
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "OpenAI-Beta": "responses=experimental",
    originator: "codex_cli_rs",
    "User-Agent": openAICodexUserAgent,
  };
  if (settings.chatGPTAccountId) {
    headers["chatgpt-account-id"] = settings.chatGPTAccountId;
  }
  if (task.conversation_id) {
    const sessionId = `canvas-realm-${task.conversation_id}`;
    headers.conversation_id = sessionId;
    headers.session_id = sessionId;
  }

  const response = await fetchWithOptionalProxy(openAIChatGPTCodexResponsesUrl, {
    method: "POST",
    headers,
    body: JSON.stringify(body),
    signal: requestSignal(signal),
  }, settings.openaiOAuthProxyUrl);

  if (!response.ok) {
    const text = await response.text();
    const message = formatModelError(response.status, text, "OpenAI OAuth Codex image generation failed");
    if (response.status === 401 && settings.oauthAccountId) {
      updateOpenAIOAuthAccountStatus(settings.oauthAccountId, "error", message);
    }
    throw new Error(message);
  }

  const text = await response.text();
  const images = extractOpenAIOAuthImagesFromResponsesStream(text);
  if (images.length === 0) {
    throw new Error("OpenAI OAuth Codex Responses 未返回图片数据");
  }
  meterResponse(settings, response.headers, null);
  return { data: images };
}

async function buildOpenAIOAuthResponsesBody(
  task: GenerationTaskRow,
  sourceImagePaths: string[],
  settings: ImageRequestSettings,
): Promise<Record<string, unknown>> {
  const content: Array<Record<string, string>> = [{ type: "input_text", text: buildImagePrompt(task, settings.capabilities) }];
  if (task.mode !== "text_to_image") {
    if (sourceImagePaths.length === 0) {
      throw new Error("缺少参考图，无法调用图片编辑接口");
    }
    for (const sourceImagePath of sourceImagePaths) {
      const source = await readStorageFile(sourceImagePath);
      content.push({
        type: "input_image",
        image_url: `data:${source.mimeType};base64,${Buffer.from(source.bytes).toString("base64")}`,
      });
    }
  }

  const tool: Record<string, unknown> = {
    type: "image_generation",
    action: task.mode === "text_to_image" ? "generate" : "edit",
    model: settings.imageModel,
    output_format: "png",
  };
  const apiSize = taskModelSize(task, settings.capabilities);
  if (apiSize) {
    tool.size = apiSize;
  }

  return {
    instructions: "",
    stream: true,
    reasoning: { effort: "medium", summary: "auto" },
    parallel_tool_calls: true,
    include: ["reasoning.encrypted_content"],
    model: openAICodexResponsesModel,
    store: false,
    tool_choice: { type: "image_generation" },
    input: [{ type: "message", role: "user", content }],
    tools: [tool],
  };
}

async function fetchFromChannel(settings: ImageRequestSettings, path: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(`${settings.baseUrl}${path}`, init);
  } catch (error) {
    throw toConnectionError(error, settings);
  }
}

/** 网络错误和超时允许切换渠道；用户主动停止（AbortError）原样抛出 */
function toConnectionError(error: unknown, settings: ImageRequestSettings): unknown {
  if (isAbortError(error)) {
    return error;
  }
  const timedOut = error instanceof DOMException && error.name === "TimeoutError";
  return new ChannelError(
    `${settings.channelName ?? "模型渠道"}：${timedOut ? "模型接口超时，请稍后重试" : "无法连接模型接口，请检查渠道地址和网络"}`,
    true,
  );
}

async function readModelResponse(
  response: Response,
  fallback: string,
  settings: ImageRequestSettings,
): Promise<unknown> {
  if (!response.ok) {
    const text = await response.text().catch(() => "");
    const messagePrefix = settings.channelName ? `${settings.channelName}：` : "";
    const message = `${messagePrefix}${formatModelError(response.status, text, fallback)}`;
    if (settings.provider === "openai_oauth" && response.status === 401 && settings.oauthAccountId) {
      updateOpenAIOAuthAccountStatus(settings.oauthAccountId, "error", message);
    }
    throw new ChannelError(message, isRetryableChannelResponse(response.status, text));
  }

  let text: string;
  try {
    text = await response.text();
  } catch (error) {
    throw toConnectionError(error, settings);
  }
  try {
    const payload = JSON.parse(text) as unknown;
    meterResponse(settings, response.headers, payload);
    return payload;
  } catch {
    throw new Error("模型接口返回了无法解析的内容");
  }
}

function normalizeImageItems(payload: unknown): ImageApiItem[] {
  const response = payload as ImageApiResponse;
  if (!Array.isArray(response.data)) {
    return [];
  }

  return response.data.filter((item) => item.b64_json || item.url);
}

async function materializeImageItem(item: ImageApiItem, signal?: AbortSignal): Promise<MaterializedImage> {
  if (item.b64_json) {
    const bytes = new Uint8Array(Buffer.from(item.b64_json.replace(/^data:[^,]*,/, ""), "base64"));
    if (bytes.byteLength > maxDownloadedImageBytes) {
      throw new Error("模型返回图片过大");
    }
    return {
      bytes,
      // 不同供应商返回 PNG / JPEG / WEBP 不一，以实际内容为准。
      mimeType: detectImageMime(bytes) ?? item.mimeType ?? "image/png",
    };
  }

  if (item.url) {
    return downloadImage(item.url, signal);
  }

  throw new Error("模型返回了无法识别的图片格式");
}

async function downloadImage(url: string, signal?: AbortSignal): Promise<MaterializedImage> {
  if (/^data:image\//i.test(url)) {
    return materializeImageItem({ b64_json: url }, signal);
  }
  await assertSafeImageDownloadUrl(url);
  const response = await fetch(url, {
    headers: {
      "User-Agent": IMAGE_USER_AGENT,
    },
    signal: requestSignal(signal),
  });

  if (!response.ok) {
    throw new Error(`图片下载失败: ${response.status}`);
  }

  const contentLength = Number(response.headers.get("content-length") ?? 0);
  if (Number.isFinite(contentLength) && contentLength > maxDownloadedImageBytes) {
    throw new Error("图片下载失败：文件过大");
  }

  const reader = response.body?.getReader();
  if (!reader) {
    throw new Error("图片下载失败：响应体为空");
  }

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    totalBytes += value.byteLength;
    if (totalBytes > maxDownloadedImageBytes) {
      throw new Error("图片下载失败：文件过大");
    }
    chunks.push(value);
  }

  const bytes = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  // 对象存储常返回 application/octet-stream，以实际内容判断格式。
  const mimeType = detectImageMime(bytes);
  assertSupportedImage(mimeType);
  return { bytes, mimeType };
}

async function assertSafeImageDownloadUrl(rawUrl: string): Promise<void> {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("图片下载失败：URL 不合法");
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
    throw new Error("图片下载失败：仅允许 HTTP/HTTPS URL");
  }

  const addresses = isIP(parsed.hostname)
    ? [{ address: parsed.hostname }]
    : await lookup(parsed.hostname, { all: true, verbatim: true });
  if (addresses.some((item) => isPrivateAddress(item.address))) {
    throw new Error("图片下载失败：不允许访问内网地址");
  }
}

function isPrivateAddress(address: string): boolean {
  if (address === "::1" || address.toLowerCase().startsWith("fe80:")) {
    return true;
  }

  if (address.startsWith("fc") || address.startsWith("fd")) {
    return true;
  }

  const parts = address.split(".").map((part) => Number(part));
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part))) {
    return false;
  }

  const [a, b] = parts;
  return (
    a === 10 ||
    a === 127 ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    a === 0
  );
}

function requestSignal(signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(appConfig.imageRequestTimeoutMs);
  if (!signal) {
    return timeoutSignal;
  }
  return AbortSignal.any([signal, timeoutSignal]);
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === "AbortError";
}
