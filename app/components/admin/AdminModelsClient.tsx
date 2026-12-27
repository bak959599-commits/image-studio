"use client";

import { useEffect, useMemo, useState } from "react";
import { KeyRound, Plus, RefreshCw, Save, Trash2 } from "lucide-react";
import clsx from "clsx";
import type { ImageProvider, PublicAdminSettings, PublicImageProviderChannel } from "@/lib/types";
import { imageConcurrencyLimits } from "@/lib/types";
import { apiJson, errorText } from "@/components/client-api";
import { reportFailure } from "@/components/session";
import { ListLoading } from "@/components/admin/TabbedAdmin";
import { useUnsavedChangesGuard } from "@/components/ui/use-unsaved-guard";
import { WrapInput } from "@/components/ui/WrapInput";
import { sourceTone } from "@/components/tone";
import { AdminShell } from "./AdminShell";
import { ModelCatalogPanel } from "./ModelCatalogPanel";

type EditableChannel = PublicImageProviderChannel & { apiKey: string };

/** 会提交到服务端的内容；用于保存，也用于判断是否有未保存的修改 */
interface ModelSettingsForm {
  imageProvider: ImageProvider;
  imageConcurrency: number;
  promptOptimizerModel: string;
  promptOptimizerEnabled: boolean;
  channels: EditableChannel[];
}

function formFromSettings(settings: PublicAdminSettings): ModelSettingsForm {
  return {
    imageProvider: settings.imageProvider,
    imageConcurrency: settings.imageConcurrency,
    promptOptimizerModel: settings.promptOptimizerModel,
    promptOptimizerEnabled: settings.promptOptimizerEnabled,
    channels: settings.imageProviderChannels.map((channel) => ({ ...channel, apiKey: "" })),
  };
}

function toPayload(form: ModelSettingsForm) {
  const { channels, ...rest } = form;
  return {
    ...rest,
    imageProviderChannels:
      form.imageProvider === "openai_oauth" || channels.length === 0
        ? undefined
        : channels.map((channel) => ({
            id: channel.id,
            name: channel.name,
            enabled: channel.enabled,
            priority: channel.priority,
            baseUrl: channel.baseUrl,
            model: channel.model,
            apiKey: channel.apiKey.trim() || null,
          })),
  };
}

const noChannels: PublicImageProviderChannel[] = [];
interface SettingsResponse {
  settings: PublicAdminSettings;
}

export function AdminModelsClient() {
  const [settings, setSettings] = useState<PublicAdminSettings | null>(null);
  const [imageProvider, setImageProvider] = useState<ImageProvider>("sub2api");
  const [channels, setChannels] = useState<EditableChannel[]>([]);
  const [imageConcurrency, setImageConcurrency] = useState(2);
  const [promptOptimizerModel, setPromptOptimizerModel] = useState("gpt-5.5");
  const [promptOptimizerEnabled, setPromptOptimizerEnabled] = useState(true);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const form = useMemo<ModelSettingsForm>(
    () => ({ imageProvider, imageConcurrency, promptOptimizerModel, promptOptimizerEnabled, channels }),
    [channels, imageConcurrency, imageProvider, promptOptimizerEnabled, promptOptimizerModel],
  );
  const dirty = useMemo(
    () => settings !== null && JSON.stringify(toPayload(form)) !== JSON.stringify(toPayload(formFromSettings(settings))),
    [form, settings],
  );
  useUnsavedChangesGuard(dirty);

  /** 改了地址必须重新填密钥，否则保存会被拒绝：不能让已有的密钥发到别的地址去 */
  function needsNewKey(channel: EditableChannel): boolean {
    const saved = settings?.imageProviderChannels.find(({ id }) => id === channel.id)?.baseUrl;
    const trimmed = (address: string): string => address.trim().replace(/\/+$/, "");
    return channel.apiKeyConfigured && saved !== undefined && trimmed(saved) !== trimmed(channel.baseUrl);
  }

  function reload(): void {
    if (!dirty || window.confirm("有未保存的修改，刷新后会丢失。确定刷新吗？")) {
      setMessage("");
      void loadSettings();
    }
  }

  async function loadSettings(): Promise<void> {
    setLoading(true);
    setError("");
    try {
      const payload = await apiJson<SettingsResponse>("/api/admin/settings");
      const next = formFromSettings(payload.settings);
      setSettings(payload.settings);
      setImageProvider(next.imageProvider);
      setImageConcurrency(next.imageConcurrency);
      setPromptOptimizerModel(next.promptOptimizerModel);
      setPromptOptimizerEnabled(next.promptOptimizerEnabled);
      setChannels(next.channels);
    } catch (caught) {
      setError(reportFailure(caught, "模型配置加载失败"));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadSettings();
  }, []);

  function updateChannel(id: string, patch: Partial<EditableChannel>): void {
    setChannels((current) => current.map((channel) => (channel.id === id ? { ...channel, ...patch } : channel)));
  }

  function addChannel(): void {
    setChannels((current) => [
      ...current,
      {
        id: `channel_${Date.now()}`,
        name: current.length === 0 ? "主渠道" : `备用渠道 ${current.length + 1}`,
        enabled: true,
        priority: Math.max(0, ...current.map((channel) => channel.priority)) + 1,
        baseUrl: "",
        model: "",
        builtin: false,
        apiKeyConfigured: false,
        apiKey: "",
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      },
    ]);
  }

  function removeChannel(id: string): void {
    setChannels((current) => (current.filter((channel) => channel.id !== id)));
  }

  async function saveSettings(): Promise<void> {
    setSaving(true);
    setMessage("");
    setError("");
    try {
      await apiJson<SettingsResponse>("/api/admin/settings", {
        method: "PUT",
        body: JSON.stringify(toPayload(form)),
      });
      setMessage("模型与接口配置已保存。");
      await loadSettings();
    } catch (caught) {
      setError(errorText(caught, "模型配置保存失败"));
    } finally {
      setSaving(false);
    }
  }

  const savedChannels = settings?.imageProviderChannels ?? noChannels;

  return (
    <AdminShell
      active="models"
      title="模型与接口"
      description="集中管理模型渠道、图片模型目录、并发请求数和提示词优化模型。"
      actions={
        <>
          <button className="button" type="button" onClick={reload} disabled={loading}>
            <RefreshCw size={16} aria-hidden="true" />
            刷新
          </button>
          <button className="button primary" type="button" onClick={() => void saveSettings()} disabled={saving}>
            <Save size={16} aria-hidden="true" />
            保存配置
          </button>
        </>
      }
    >
      {error && !dirty ? <div className="toast-line error">{error}</div> : null}
      {message ? <div className="toast-line">{message}</div> : null}

      <section className="panel admin-ops-panel">
        <div className="panel-body form-stack">
          <div className="field-row wide-fields">
            <div className="field">
              <label>图片接口模式</label>
              <select className="select" value={imageProvider} onChange={(event) => setImageProvider(event.target.value as ImageProvider)}>
                <option value="sub2api">OpenAI-compatible API Key</option>
                <option value="openai_oauth">内置 OpenAI OAuth（实验性）</option>
              </select>
            </div>
            <div className="field">
              <label>并发请求数</label>
              <input className="input" type="number" min={imageConcurrencyLimits.min} max={imageConcurrencyLimits.max} value={imageConcurrency} onChange={(event) => setImageConcurrency(Number(event.target.value))} />
            </div>
            <div className="field">
              <label>提示词优化模型</label>
              <input className="input" value={promptOptimizerModel} onChange={(event) => setPromptOptimizerModel(event.target.value)} placeholder="gpt-5.5" />
            </div>
          </div>

          <label className="switch-row admin-setting-switch">
            <input type="checkbox" checked={promptOptimizerEnabled} onChange={(event) => setPromptOptimizerEnabled(event.target.checked)} />
            <span>
              <strong>启用提示词优化</strong>
              <small>会调用上方文本模型并产生费用；关闭后用户界面不再显示该按钮。</small>
            </span>
          </label>

          {imageProvider === "openai_oauth" ? (
            <div className="admin-model-note">
              <KeyRound size={18} aria-hidden="true" />
              <span>当前使用内置 OAuth 模式。Base URL、模型和 API Key 会由已连接的 OpenAI 账号接管。</span>
            </div>
          ) : (
            <div className="provider-channel-section">
              <div className="section-title-row">
                <strong>模型渠道池</strong>
                <button className="button subtle" type="button" onClick={addChannel}>
                  <Plus size={16} aria-hidden="true" />
                  增加渠道
                </button>
              </div>
              {!settings && !error ? <ListLoading /> : null}
              {settings && channels.length === 0 && !loading ? (
                <div className="model-empty-notice" role="status">
                  <strong>未配置渠道</strong>
                  <span>添加一个 OpenAI-compatible 渠道（例如 LiteLLM 网关）并保存后，才能同步模型和生成图片。</span>
                </div>
              ) : null}
              <div className="provider-channel-list">
                {channels.map((channel) => (
                  <article className={clsx("provider-channel-card", !channel.enabled && "disabled")} key={channel.id}>
                    <div className="provider-channel-head">
                      <label className="switch-row">
                        <input type="checkbox" checked={channel.enabled} onChange={(event) => updateChannel(channel.id, { enabled: event.target.checked })} />
                        <span>
                          <strong data-source={sourceTone(channel.name)}>{channel.name}</strong>
                          <small>优先级 {channel.priority}</small>
                        </span>
                      </label>
                      {channel.builtin ? (
                        <span className="badge success">内置 · 由部署配置提供</span>
                      ) : (
                        <span className={clsx("badge", channel.apiKeyConfigured || channel.apiKey ? "success" : "danger")}>
                          {channel.apiKeyConfigured || channel.apiKey ? "Key 已配置" : "缺少 Key"}
                        </span>
                      )}
                    </div>
                    <div className="provider-channel-fields">
                      <label>
                        渠道名称
                        <WrapInput value={channel.name} onChange={(name) => updateChannel(channel.id, { name })} />
                      </label>
                      <label>
                        优先级
                        <input type="number" min={1} value={channel.priority} onChange={(event) => updateChannel(channel.id, { priority: Number(event.target.value) })} />
                      </label>
                      {channel.builtin ? null : (
                        <label>
                          {needsNewKey(channel) ? "API Key（改了 Base URL，必须重新填写）" : "API Key"}
                          <input type="password" autoComplete="new-password" value={channel.apiKey} required={needsNewKey(channel)} onChange={(event) => updateChannel(channel.id, { apiKey: event.target.value })} placeholder={channel.apiKeyConfigured && !needsNewKey(channel) ? "留空表示不修改" : "填写后保存"} />
                        </label>
                      )}
                      <label className="full-row">
                        Base URL
                        <WrapInput value={channel.baseUrl} readOnly={channel.builtin} placeholder="https://api.example.com/v1" onChange={(baseUrl) => updateChannel(channel.id, { baseUrl })} />
                      </label>
                    </div>
                    {channel.builtin ? (
                      <small className="field-hint">地址和密钥来自服务器环境变量，不能在这里修改。要接入其他中转站，请点击“增加渠道”。</small>
                    ) : (
                      <button className="button danger" type="button" onClick={() => removeChannel(channel.id)} disabled={channel.apiKeyConfigured && channels.length <= 1}>
                        <Trash2 size={16} aria-hidden="true" />
                        移除
                      </button>
                    )}
                  </article>
                ))}
              </div>
            </div>
          )}
          {dirty ? (
            <div className="unsaved-notice" role="status">
              <div>
                <strong>有未保存的修改</strong>
                <span className={clsx(error && "error")}>{error || "保存后才会生效，也才能从渠道同步模型。"}</span>
              </div>
              <button className="button primary" type="button" onClick={() => void saveSettings()} disabled={saving}>
                <Save size={16} aria-hidden="true" />
                {saving ? "保存中" : "保存配置"}
              </button>
            </div>
          ) : null}
          {settings?.openaiOAuthProxyConfigured ? <div className="toast-line">OAuth 代理已配置：{settings.openaiOAuthProxyDisplay}</div> : null}
        </div>
      </section>

      <ModelCatalogPanel channels={savedChannels} unsaved={dirty} />
    </AdminShell>
  );
}
