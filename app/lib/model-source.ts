// 模型来源标签与展示名称。前后端共用的纯函数。
import type { ImageModelChannelBinding } from "./types";

interface SourcedModel {
  /** 管理员手动设置的来源标签；null 表示自动 */
  sourceLabel: string | null;
  vendor: string;
  channels: ImageModelChannelBinding[];
}

interface NamedChannel {
  id: string;
  name: string;
}

/**
 * 来源标签：手动设置 > 唯一绑定渠道的当前名称 > 厂商。
 * 渠道名实时读取，因此渠道改名后立即生效。
 */
export function modelSource(model: SourcedModel, channels: NamedChannel[]): string {
  if (model.sourceLabel) {
    return model.sourceLabel;
  }
  const bound = model.channels.length === 1 ? channels.find((channel) => channel.id === model.channels[0].channelId) : null;
  return bound?.name ?? model.vendor;
}

/**
 * 展示名称，例如 "gpt-image-2.5-flare · Codex"。
 * sameNamed 是目录里显示名称相同的模型：来源也相同时（一个网关聚合了多个厂商），再用厂商或 API 名称区分。
 */
export function modelLabel<T extends SourcedModel & { id: string; apiModel: string; displayName: string }>(
  model: T,
  sameNamed: T[],
  channels: NamedChannel[],
): string {
  const source = modelSource(model, channels);
  const label = source ? `${model.displayName} · ${source}` : model.displayName;
  const twins = sameNamed.filter(
    (other) => other.id !== model.id && other.displayName === model.displayName && modelSource(other, channels) === source,
  );
  if (twins.length === 0) {
    return label;
  }
  const vendorIsUnique = model.vendor !== "" && model.vendor !== source && twins.every((other) => other.vendor !== model.vendor);
  return `${label}（${vendorIsUnique ? model.vendor : model.apiModel}）`;
}
