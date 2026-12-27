// 从 OpenAI-compatible 渠道读取模型列表（GET {baseUrl}/models）。
import { parseModelInfo } from "./gateway-metadata";
import type { GatewayModelMetadata } from "./gateway-metadata";
import { cleanModelErrorText } from "./model-error";
import type { ChannelModelSource, ImageProviderChannel } from "./types";

const requestTimeoutMs = 20_000;
const maxModels = 2_000;

export function parseModelList(payload: unknown): string[] {
  const record = payload as { data?: unknown; models?: unknown } | null;
  const items = Array.isArray(payload) ? payload : Array.isArray(record?.data) ? record.data : record?.models;
  if (!Array.isArray(items)) {
    throw new Error("渠道返回的模型列表格式不正确");
  }
  const names = items
    .map((item: unknown) => (typeof item === "string" ? item : (item as { id?: unknown } | null)?.id))
    .filter((name): name is string => typeof name === "string")
    .map((name) => name.trim())
    .filter((name) => name.length > 0 && name.length <= 200);
  return Array.from(new Set(names)).slice(0, maxModels).sort((left, right) => left.localeCompare(right));
}

export interface ChannelModel {
  name: string;
  /** 渠道没有提供元数据时为 null */
  metadata: GatewayModelMetadata | null;
}

type ChannelEndpoint = Pick<ImageProviderChannel, "baseUrl" | "apiKey">;

/** 优先读取 LiteLLM 的 /model/info；不是 LiteLLM 或没有权限时退回标准的 /v1/models */
export async function discoverChannelModels(
  channel: ChannelEndpoint,
): Promise<{ source: ChannelModelSource; models: ChannelModel[] }> {
  const gatewayModels = await fetchModelInfo(channel);
  if (gatewayModels) {
    return { source: "model_info", models: gatewayModels.slice(0, maxModels) };
  }
  const names = await fetchChannelModels(channel);
  return { source: "models", models: names.map((name) => ({ name, metadata: null })) };
}

async function fetchModelInfo(channel: ChannelEndpoint): Promise<ChannelModel[] | null> {
  // /model/info 在网关根路径，不在 /v1 下
  const root = channel.baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  try {
    const response = await fetch(`${root}/model/info`, {
      headers: { Authorization: `Bearer ${channel.apiKey}`, Accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
    return response.ok ? parseModelInfo(await response.json()) : null;
  } catch {
    return null; // 连接问题由随后的 /v1/models 请求报告
  }
}

export function channelModelsUrl(channel: Pick<ImageProviderChannel, "baseUrl">): string {
  return `${channel.baseUrl.replace(/\/+$/, "")}/models`;
}

export async function fetchChannelModels(channel: ChannelEndpoint): Promise<string[]> {
  let response: Response;
  try {
    response = await fetch(channelModelsUrl(channel), {
      headers: { Authorization: `Bearer ${channel.apiKey}`, Accept: "application/json" },
      cache: "no-store",
      signal: AbortSignal.timeout(requestTimeoutMs),
    });
  } catch (error) {
    const timedOut = error instanceof DOMException && error.name === "TimeoutError";
    const code = (error as { cause?: { code?: unknown } } | null)?.cause?.code;
    throw new Error(
      timedOut
        ? "读取模型列表超时，请检查 Base URL 和网络"
        : `无法连接${typeof code === "string" ? `（${code}）` : ""}，请检查 Base URL 和网络`,
    );
  }
  if (!response.ok) {
    const detail = cleanModelErrorText(await response.text()).slice(0, 200);
    const hint = [401, 403].includes(response.status) ? "，API Key 无效或没有权限" : "";
    throw new Error(`读取模型列表失败（HTTP ${response.status}${hint}）${detail ? `：${detail}` : ""}`);
  }
  return parseModelList(await response.json().catch(() => null));
}
