import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { channelModelsUrl, discoverChannelModels } from "@/lib/channel-models";
import { getImageProviderChannels } from "@/lib/db";
import { handleRouteError, jsonError, readJson } from "@/lib/http";
import {
  importChannelModels,
  listImageModels,
  modelServesName,
  previewGatewayRefresh,
  refreshFromGateway,
} from "@/lib/image-models";
import { findModelPreset, looksLikeImageModel } from "@/lib/model-presets";
import type { DiscoveredChannelModel } from "@/lib/types";
import { syncChannelModelsSchema } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 两个列表各最多 500 个名称，每个最长 200 字 */
const maxBodyBytes = 1024 * 1024;

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    requireAdmin(request);
    const input = syncChannelModelsSchema.parse(await readJson(request, { maxBytes: maxBodyBytes }));
    const channel = getImageProviderChannels().find((item) => item.id === input.channelId);
    if (!channel) {
      return jsonError("渠道不存在，请先保存渠道配置", 404);
    }

    let result: Awaited<ReturnType<typeof discoverChannelModels>>;
    try {
      result = await discoverChannelModels(channel);
    } catch (error) {
      const reason = error instanceof Error ? error.message : "读取模型列表失败";
      // 不用 502：Cloudflare 可能把源站的 502 替换成自己的错误页，导致具体原因丢失。
      return jsonError(`渠道「${channel.name}」${reason}。请求地址：${channelModelsUrl(channel)}`, 424);
    }
    const { source, models: channelModels } = result;

    if (input.models || input.refresh) {
      const pick = (names: string[] = []) => channelModels.filter((model) => names.includes(model.name));
      const refreshed = refreshFromGateway(channel.id, pick(input.refresh));
      return NextResponse.json({ source, refreshed, ...importChannelModels(channel.id, pick(input.models)) });
    }

    const existing = listImageModels();
    const discovered: DiscoveredChannelModel[] = channelModels.map(({ name, metadata }) => {
      const knownImage = metadata?.mode === "image_generation";
      const preset = findModelPreset(name, knownImage);
      const match = existing.find((model) => modelServesName(model, channel.id, name));
      const exists = Boolean(
        match && (match.channels.length === 0 || match.channels.some((item) => item.channelId === channel.id)),
      );
      return {
        apiModel: name,
        exists,
        suggested: metadata?.mode ? knownImage : looksLikeImageModel(name),
        vendor: metadata?.providerLabel ?? preset?.vendor ?? "",
        presetId: preset?.id ?? null,
        retires: metadata?.retires ?? null,
        refresh: match && exists ? previewGatewayRefresh(match, metadata) : null,
      };
    });
    return NextResponse.json({ source, discovered, requestUrl: channelModelsUrl(channel) });
  } catch (error) {
    return handleRouteError(error);
  }
}
