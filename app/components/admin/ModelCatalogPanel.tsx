"use client";

import { useCallback, useEffect, useState } from "react";
import { ArrowDown, ArrowUp, DownloadCloud, Pencil, Plus, Star, Trash2 } from "lucide-react";
import clsx from "clsx";
import { Drawer } from "@/components/ui/Drawer";
import { SelectMenu } from "@/components/ui/SelectMenu";
import { sourceTone } from "@/components/tone";
import { apiJson, errorText } from "@/components/client-api";
import { reportFailure } from "@/components/session";
import { ListLoading } from "@/components/admin/TabbedAdmin";
import type { ChannelModelSource, DiscoveredChannelModel, ImageModel, PublicImageProviderChannel } from "@/lib/types";
import { defaultPriceMarkup, defaultUsdCnyRate, hasPriceMatrix, priceNotices, priceRange } from "@/lib/pricing";
import type { PriceSettings } from "@/lib/pricing";
import { modelSource } from "@/lib/model-source";
import { BulkModelEditor } from "./BulkModelEditor";
import type { BulkModelChanges, BulkPriceOptions } from "./BulkModelEditor";
import { ModelEditor, draftFromModel, emptyModelDraft } from "./ModelEditor";
import type { ModelDraft } from "./ModelEditor";

interface ModelListResponse {
  priceSettings: PriceSettings;
  models: ImageModel[];
  defaultCostPerImage: number;
}

interface SyncState {
  channelId: string;
  source: ChannelModelSource;
  discovered: DiscoveredChannelModel[];
  selected: string[];
  refresh: string[];
}

/** 列表里标明计价方式和价格 */
function priceLabel({ price }: ImageModel): string {
  return price.usage ? priceRange(price) : `${hasPriceMatrix(price) ? "定价表" : "统一价"} ${priceRange(price)}`;
}

function capabilityTags(model: ImageModel): string[] {
  const { capabilities } = model;
  return [
    capabilities.textToImage ? "文生图" : "",
    capabilities.imageEdit ? `图生图 ≤${capabilities.maxReferenceImages} 张` : "",
    capabilities.qualities.length > 0 ? `画质 ${capabilities.qualities.join("/")}` : "",
    Object.keys(capabilities.extraParams).length > 0 ? "附加参数" : "",
  ].filter(Boolean);
}

export function ModelCatalogPanel({ channels, unsaved }: { channels: PublicImageProviderChannel[]; unsaved: boolean }) {
  const [models, setModels] = useState<ImageModel[]>([]);
  const [defaultCost, setDefaultCost] = useState(0);
  const [priceSettings, setPriceSettings] = useState<PriceSettings>({ usdCnyRate: defaultUsdCnyRate, priceMarkup: defaultPriceMarkup });
  const [draft, setDraft] = useState<ModelDraft | null>(null);
  const [syncChannelId, setSyncChannelId] = useState("");
  const [sync, setSync] = useState<SyncState | null>(null);
  const [emptyResult, setEmptyResult] = useState<{ channel: PublicImageProviderChannel; url: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  /** 列表没有读到。与其他操作的错误分开：列表读到时只清这一条 */
  const [listError, setListError] = useState("");

  const [sourceFilter, setSourceFilter] = useState("");
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  /** 模型列表读到过一次 */
  const [loaded, setLoaded] = useState(false);
  const [bulkOpen, setBulkOpen] = useState(false);

  const sourceOf = (model: ImageModel): string => modelSource(model, channels) || "未标注";
  const sources = Array.from(new Set(models.map(sourceOf)));
  const activeFilter = sources.includes(sourceFilter) ? sourceFilter : "";
  const visibleModels = activeFilter ? models.filter((model) => sourceOf(model) === activeFilter) : models;
  // 只对看得见的模型生效，避免误改被筛选隐藏的模型。
  const visibleSelectedIds = visibleModels.filter((model) => selectedIds.includes(model.id)).map((model) => model.id);
  const allVisibleSelected = visibleModels.length > 0 && visibleSelectedIds.length === visibleModels.length;

  function channelNames(model: ImageModel): string {
    return model.channels.length === 0
      ? "任意"
      : model.channels.map((binding) => channels.find((channel) => channel.id === binding.channelId)?.name ?? "已移除").join("、");
  }

  const activeChannelId = channels.some((channel) => channel.id === syncChannelId) ? syncChannelId : channels[0]?.id ?? "";

  const loadModels = useCallback(async (): Promise<void> => {
    const payload = await apiJson<ModelListResponse>("/api/admin/image-models");
    setModels(payload.models);
    setLoaded(true);
    setListError("");
    setDefaultCost(payload.defaultCostPerImage);
    setPriceSettings(payload.priceSettings);
  }, []);

  // 渠道保存后可能触发旧模型迁移，因此随渠道一起刷新。
  useEffect(() => {
    loadModels().catch((caught: unknown) => setListError(reportFailure(caught, "模型列表加载失败")));
  }, [channels, loadModels]);

  async function run(action: () => Promise<string>): Promise<boolean> {
    setBusy(true);
    setError("");
    setMessage("");
    setEmptyResult(null);
    try {
      setMessage(await action());
      await loadModels();
      return true;
    } catch (caught) {
      setError(errorText(caught, "操作失败"));
      return false;
    } finally {
      setBusy(false);
    }
  }

  function toggle(model: ImageModel, patch: { enabled?: boolean; isDefault?: true }, done: string): Promise<boolean> {
    return run(async () => {
      await apiJson(`/api/admin/image-models/${model.id}`, { method: "PATCH", body: JSON.stringify(patch) });
      return done;
    });
  }

  /** 与当前列表里相邻的模型交换位置；筛选时相邻项在完整列表里可能并不相邻 */
  function move(index: number, offset: -1 | 1): Promise<boolean> {
    const ids = models.map((model) => model.id);
    const from = ids.indexOf(visibleModels[index].id);
    const to = ids.indexOf(visibleModels[index + offset].id);
    [ids[from], ids[to]] = [ids[to], ids[from]];
    return run(async () => {
      await apiJson("/api/admin/image-models/reorder", { method: "PUT", body: JSON.stringify({ ids }) });
      return "排序已更新。";
    });
  }

  function applyBulk(changes: BulkModelChanges, options: BulkPriceOptions = {}): Promise<boolean> {
    return run(async () => {
      const { updated } = await apiJson<{ updated: number }>("/api/admin/image-models/bulk", {
        method: "PATCH",
        body: JSON.stringify({ ids: visibleSelectedIds, changes, ...options }),
      });
      return `已更新 ${updated} 个模型。`;
    });
  }

  function toggleModel(id: string): void {
    setSelectedIds((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
  }

  function remove(model: ImageModel): Promise<boolean> | undefined {
    if (!window.confirm(`确定删除模型「${model.displayName}」吗？历史记录会保留模型名称。`)) {
      return undefined;
    }
    return run(async () => {
      await apiJson(`/api/admin/image-models/${model.id}`, { method: "DELETE" });
      return "模型已删除。";
    });
  }

  async function saveDraft(body: unknown): Promise<void> {
    await run(async () => {
      await apiJson(draft?.id ? `/api/admin/image-models/${draft.id}` : "/api/admin/image-models", {
        method: draft?.id ? "PATCH" : "POST",
        body: JSON.stringify(body),
      });
      setDraft(null);
      return "模型已保存。";
    });
  }

  function discover(): Promise<boolean> {
    return run(async () => {
      const { discovered, requestUrl, source } = await apiJson<{
        source: ChannelModelSource;
        discovered: DiscoveredChannelModel[];
        requestUrl: string;
      }>("/api/admin/image-models/sync", {
        method: "POST",
        body: JSON.stringify({ channelId: activeChannelId }),
      });
      const channel = channels.find((item) => item.id === activeChannelId);
      if (discovered.length === 0 && channel) {
        setSync(null);
        setEmptyResult({ channel, url: requestUrl });
        return "";
      }
      const selected = discovered.filter((item) => !item.exists && item.suggested).map((item) => item.apiModel);
      const refresh = discovered.filter((item) => item.refresh?.recommended).map((item) => item.apiModel);
      setSync({ channelId: activeChannelId, source, discovered, selected, refresh });
      return `渠道共返回 ${discovered.length} 个模型，已勾选 ${selected.length} 个新的图片模型${refresh.length > 0 ? `、${refresh.length} 个待刷新` : ""}。`;
    });
  }

  function importSelected(): Promise<boolean> {
    return run(async () => {
      const result = await apiJson<{ imported: ImageModel[]; linked: number; refreshed: number }>("/api/admin/image-models/sync", {
        method: "POST",
        body: JSON.stringify({ channelId: sync?.channelId, models: sync?.selected, refresh: sync?.refresh }),
      });
      setSync(null);
      const sourceName = channels.find((channel) => channel.id === sync?.channelId)?.name ?? "所选渠道";
      return `已从「${sourceName}」导入 ${result.imported.length} 个模型，来源显示为「${sourceName}」${result.linked > 0 ? `，并为 ${result.linked} 个已有模型补充渠道` : ""}${result.refreshed > 0 ? `，刷新 ${result.refreshed} 个` : ""}。请核对价格和能力配置。`;
    });
  }

  function toggleSelected(key: "selected" | "refresh", apiModel: string): void {
    setSync((current) =>
      current && {
        ...current,
        [key]: current[key].includes(apiModel)
          ? current[key].filter((item) => item !== apiModel)
          : [...current[key], apiModel],
      },
    );
  }

  return (
    <section className="panel admin-ops-panel model-catalog-panel">
      <div className="panel-body form-stack">
        <div className="section-title-row">
          <strong>图片模型目录</strong>
          <div className="model-catalog-actions">
            <SelectMenu
              aria-label="同步来源渠道"
              placeholder="未配置渠道"
              value={activeChannelId}
              options={channels.map((channel) => ({
                value: channel.id,
                label: `${channel.name}${channel.builtin ? "（内置）" : ""}${channel.enabled ? "" : "（已停用）"}`,
              }))}
              onChange={setSyncChannelId}
              disabled={channels.length === 0}
            />
            <button className="button" type="button" onClick={() => void discover()} disabled={busy || unsaved || !activeChannelId} title={unsaved ? "请先保存配置" : undefined}>
              <DownloadCloud size={16} aria-hidden="true" />
              从渠道同步模型
            </button>
            <button className="button subtle" type="button" onClick={() => setDraft(emptyModelDraft(defaultCost))} disabled={busy}>
              <Plus size={16} aria-hidden="true" />
              手动添加
            </button>
          </div>
        </div>

        {unsaved ? <span className="field-hint">渠道配置有未保存的修改，请先保存配置，再从渠道同步模型。</span> : null}
        {emptyResult ? (
          <div className="model-empty-notice" role="status">
            <strong>渠道「{emptyResult.channel.name}」返回了 0 个模型</strong>
            <span>
              {emptyResult.channel.builtin
                ? "连接正常，但网关上还没有可用模型。常见原因：网关尚未配置任何供应商的密钥。请在服务器的网关配置里添加密钥并重启网关，然后重新同步。"
                : "连接正常，但这个 API Key 看不到任何模型。常见原因：密钥所属的分组没有分配模型，或密钥限制了可用模型。请在中转站后台检查密钥的分组和模型权限。"}
            </span>
            <span>请求地址：<code>{emptyResult.url}</code></span>
          </div>
        ) : null}
        {listError ? <div className="toast-line error">{listError}</div> : null}
        {error ? <div className="toast-line error">{error}</div> : null}
        {message ? <div className="toast-line">{message}</div> : null}

        {sync ? (
          <div className="settings-subsection">
            <h3>选择要导入的模型</h3>
            <span className="field-hint">
              {sync.source === "model_info"
                ? "已读取网关元数据：厂商、图生图和尺寸规则以网关为准。刷新已有模型只更新这几项，其余配置保持不变。"
                : "渠道只提供模型名，能力按名称预设填写，导入后请核对。"}
            </span>
            <div className="model-sync-list">
              {sync.discovered.map((item) => (
                <label className="model-sync-item" key={item.apiModel}>
                  <input
                    type="checkbox"
                    checked={item.refresh ? sync.refresh.includes(item.apiModel) : item.exists || sync.selected.includes(item.apiModel)}
                    disabled={item.exists && !item.refresh}
                    onChange={() => toggleSelected(item.refresh ? "refresh" : "selected", item.apiModel)}
                  />
                  <code>{item.apiModel}</code>
                  {item.vendor ? <span className="badge">{item.vendor}</span> : null}
                  {item.exists ? <span className="badge success">已存在</span> : null}
                  {item.refresh ? (
                    <span className="badge warning">
                      刷新：{item.refresh.fields.join("、")}
                      {item.refresh.recommended ? "" : "（会覆盖手动修改）"}
                    </span>
                  ) : null}
                  {item.retires ? <span className="badge warning">{item.retires} 下线</span> : null}
                  {!item.exists && !item.suggested ? <span className="badge neutral">可能不是图片模型</span> : null}
                </label>
              ))}
            </div>
            <div className="model-catalog-actions">
              <button className="button primary" type="button" onClick={() => void importSelected()} disabled={busy || sync.selected.length + sync.refresh.length === 0}>
                导入 {sync.selected.length} 个{sync.refresh.length > 0 ? `，刷新 ${sync.refresh.length} 个` : ""}
              </button>
              <button className="button subtle" type="button" onClick={() => setSync(null)}>取消</button>
            </div>
          </div>
        ) : null}

        <Drawer wide open={draft !== null} area="models" title={draft?.id ? "编辑模型" : "添加模型"} onClose={() => setDraft(null)}>
          {draft ? (
            <ModelEditor
              key={draft.id ?? "new"}
              initial={draft}
              channels={channels}
              priceSettings={priceSettings}
              saving={busy}
              onSave={saveDraft}
              onCancel={() => setDraft(null)}
            />
          ) : null}
          {error ? <div className="toast-line error">{error}</div> : null}
        </Drawer>

        {models.length > 0 ? (
          <div className="model-catalog-toolbar">
            <label className="model-sync-item">
              <input
                type="checkbox"
                checked={allVisibleSelected}
                onChange={() => setSelectedIds(allVisibleSelected ? [] : visibleModels.map((model) => model.id))}
              />
              <span className="item-text">{activeFilter ? `全选「${activeFilter}」` : "全选"}（{visibleSelectedIds.length}/{visibleModels.length}）</span>
            </label>
            <label className="model-sync-item" htmlFor="modelSourceFilter">
              来源
              <SelectMenu
                id="modelSourceFilter"
                value={activeFilter}
                options={[
                  { value: "", label: `全部来源（${models.length}）` },
                  ...sources.map((source) => ({
                    value: source,
                    label: `${source}（${models.filter((model) => sourceOf(model) === source).length}）`,
                  })),
                ]}
                onChange={(value) => { setSourceFilter(value); setSelectedIds([]); }}
              />
            </label>
          </div>
        ) : null}
        <Drawer wide open={bulkOpen && visibleSelectedIds.length > 0} area="models" title="批量修改" onClose={() => setBulkOpen(false)}>
          <BulkModelEditor models={visibleModels.filter((model) => visibleSelectedIds.includes(model.id))} priceSettings={priceSettings} saving={busy} onApply={applyBulk} onClear={() => setSelectedIds([])} />
          {error ? <div className="toast-line error">{error}</div> : null}
        </Drawer>

        <div className="model-catalog-list">
          {visibleModels.map((model, index) => (
            <article className={clsx("model-catalog-row", !model.enabled && "disabled")} key={model.id}>
              <div className="model-catalog-order">
                <input type="checkbox" aria-label={`选择 ${model.displayName}（${sourceOf(model)}）`} checked={selectedIds.includes(model.id)} onChange={() => toggleModel(model.id)} />
                <button className="icon-button" type="button" title="上移" aria-label={`上移 ${model.displayName}`} onClick={() => void move(index, -1)} disabled={busy || index === 0}>
                  <ArrowUp size={14} aria-hidden="true" />
                </button>
                <button className="icon-button" type="button" title="下移" aria-label={`下移 ${model.displayName}`} onClick={() => void move(index, 1)} disabled={busy || index === visibleModels.length - 1}>
                  <ArrowDown size={14} aria-hidden="true" />
                </button>
              </div>
              <div className="model-catalog-info">
                <strong>{model.displayName}</strong>
                <code>{model.apiModel}</code>
                {model.description ? <small>{model.description}</small> : null}
                <div className="model-catalog-tags">
                  {model.isDefault ? <span className="badge success">默认</span> : null}
                  {!model.enabled ? <span className="badge neutral">已停用</span> : null}
                  {model.vendor ? <span className="badge">{model.vendor}</span> : null}
                  <span className="badge">{priceLabel(model)}</span>
                  {priceNotices(model.price, model.capabilities, model.gateway?.pricing).map((notice) => <span className="badge warning" key={notice}>{notice}</span>)}
                  {!model.gateway?.pricing ? (
                    <span className="badge neutral">{model.costPerImage > 0 ? `成本 $${model.costPerImage}/张` : "成本未知"}</span>
                  ) : null}
                  {model.gateway?.retires ? <span className="badge warning" title="网关公布的下线日期">{model.gateway.retires} 下线</span> : null}
                  {capabilityTags(model).map((tag) => <span className="badge" data-mode={tag === "文生图" ? "text_to_image" : tag.startsWith("图生图") ? "image_to_image" : undefined} key={tag}>{tag}</span>)}
                </div>
              </div>
              <div className="model-catalog-source">
                <span className="badge" data-source={sourceTone(sourceOf(model))}>{sourceOf(model)}</span>
                <small>{model.sourceLabel ? `手动标签 · 渠道：${channelNames(model)}` : `渠道：${channelNames(model)}`}</small>
              </div>
              <div className="model-catalog-actions">
                {model.enabled && !model.isDefault ? (
                  <button className="button subtle" type="button" onClick={() => void toggle(model, { isDefault: true }, "默认模型已更新。")} disabled={busy}>
                    <Star size={14} aria-hidden="true" />
                    设为默认
                  </button>
                ) : null}
                <button
                  className="button subtle"
                  type="button"
                  onClick={() => void toggle(model, { enabled: !model.enabled }, model.enabled ? "模型已停用。" : "模型已启用。")}
                  disabled={busy}
                >
                  {model.enabled ? "停用" : "启用"}
                </button>
                <button className="icon-button" type="button" title="编辑" aria-label={`编辑 ${model.displayName}`} onClick={() => setDraft(draftFromModel(model))} disabled={busy}>
                  <Pencil size={15} aria-hidden="true" />
                  <span className="action-label">编辑</span>
                </button>
                <button className="icon-button danger" type="button" title="删除" aria-label={`删除 ${model.displayName}`} onClick={() => void remove(model)} disabled={busy}>
                  <Trash2 size={15} aria-hidden="true" />
                  <span className="action-label">删除</span>
                </button>
              </div>
            </article>
          ))}
          {visibleSelectedIds.length > 0 ? (
            <div className="selection-bar" role="group" aria-label="批量操作">
              <span>已选 {visibleSelectedIds.length} 个模型</span>
              <button className="button" type="button" onClick={() => setSelectedIds([])}>取消</button>
              <button className="button primary" type="button" onClick={() => setBulkOpen(true)}>批量修改</button>
            </div>
          ) : null}
          {!loaded && !listError ? <ListLoading /> : null}
          {loaded && models.length === 0 ? (
            <div className="empty-state">
              <span>还没有图片模型。保存渠道后点击“从渠道同步模型”，或手动添加。</span>
            </div>
          ) : null}
        </div>
      </div>
    </section>
  );
}
