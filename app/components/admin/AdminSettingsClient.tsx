"use client";

import { useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { RefreshCw, Save } from "lucide-react";
import type { PublicAdminSettings, PublicUserGroup } from "@/lib/types";
import { useAccount } from "@/components/account-context";
import { apiJson } from "@/components/client-api";
import { reportFailure } from "@/components/session";
import { SelectMenu } from "@/components/ui/SelectMenu";
import { WrapInput } from "@/components/ui/WrapInput";
import { SettingsAdmin } from "./SettingsAdmin";
import { SiteIconSettings } from "./site-icon/SiteIconSettings";
import { siteProblem } from "./site-form";
import type { SiteForm, SiteProblem } from "./site-form";

interface SettingsResponse {
  settings: PublicAdminSettings;
}

interface GroupsResponse {
  groups: PublicUserGroup[];
}

export function AdminSettingsClient() {
  const { refreshSite } = useAccount();
  const [groups, setGroups] = useState<PublicUserGroup[]>([]);
  const [siteTitle, setSiteTitle] = useState("");
  const [siteSubtitle, setSiteSubtitle] = useState("");
  const [registrationEnabled, setRegistrationEnabled] = useState(true);
  const [registrationDefaultGroupId, setRegistrationDefaultGroupId] = useState("");
  const [imageRetentionDays, setImageRetentionDays] = useState(0);
  const [creditUnit, setCreditUnit] = useState("积分");
  const [creditShowYuan, setCreditShowYuan] = useState(true);
  const [usdCnyRate, setUsdCnyRate] = useState(7.2);
  const [priceMarkup, setPriceMarkup] = useState(1.2);
  const [loading, setLoading] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [problem, setProblem] = useState<SiteProblem | null>(null);
  const formRef = useRef<HTMLElement | null>(null);

  async function loadSettings(): Promise<void> {
    setLoading(true);
    setError("");
    setProblem(null);
    try {
      const [settingsPayload, groupsPayload] = await Promise.all([
        apiJson<SettingsResponse>("/api/admin/settings"),
        apiJson<GroupsResponse>("/api/admin/groups"),
      ]);
      const settings = settingsPayload.settings;
      setGroups(groupsPayload.groups);
      setSiteTitle(settings.siteTitle);
      setSiteSubtitle(settings.siteSubtitle);
      setRegistrationEnabled(settings.registrationEnabled);
      setRegistrationDefaultGroupId(settings.registrationDefaultGroupId || groupsPayload.groups[0]?.id || "");
      setImageRetentionDays(settings.imageRetentionDays);
      setCreditUnit(settings.creditUnit);
      setCreditShowYuan(settings.creditShowYuan);
      setUsdCnyRate(settings.usdCnyRate);
      setPriceMarkup(settings.priceMarkup);
    } catch (caught) {
      setError(reportFailure(caught, "站点设置加载失败"));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadSettings();
  }, []);

  // 出错的那一格可能在屏幕外
  useEffect(() => {
    const field = problem ? formRef.current?.querySelector<HTMLElement>(`[data-field="${problem.field}"]`) : null;
    field?.scrollIntoView({ block: "center", behavior: "smooth" });
    field?.querySelector<HTMLElement>("input, textarea")?.focus({ preventScroll: true });
  }, [problem]);

  async function saveSettings(): Promise<void> {
    setMessage("");
    const found = siteProblem({ siteTitle, siteSubtitle, creditUnit, usdCnyRate, priceMarkup, imageRetentionDays });
    setProblem(found);
    setError(found?.text ?? "");
    if (found) {
      return;
    }
    setSaving(true);
    try {
      await apiJson<SettingsResponse>("/api/admin/settings", {
        method: "PUT",
        body: JSON.stringify({
          siteTitle,
          siteSubtitle,
          registrationEnabled,
          registrationDefaultGroupId,
          imageRetentionDays,
          creditUnit,
          creditShowYuan,
          usdCnyRate,
          priceMarkup,
        }),
      });
      setMessage("站点设置已保存。");
      refreshSite(); // 页头和网页标题马上换成新的名称
      await loadSettings();
    } catch (caught) {
      setError(reportFailure(caught, "站点设置没有保存成功", "没有收到结果，可能已经保存。请点“刷新”看现在的设置。"));
    } finally {
      setSaving(false);
    }
  }

  /** 有问题的那一格标红，说明换成原因 */
  const field = (name: keyof SiteForm, label: string, hint: string, control: (props: { id: string; "aria-invalid": boolean; "aria-describedby": string }) => ReactNode, className = "field"): ReactNode => {
    const id = `site-${name}`;
    const text = problem?.field === name ? problem.text : "";
    return (
      <div className={className} data-field={name}>
        <label htmlFor={id}>{label}</label>
        {control({ id, "aria-invalid": text !== "", "aria-describedby": `${id}-hint` })}
        {text || hint ? <span id={`${id}-hint`} className={text ? "field-hint error-text" : "field-hint"}>{text || hint}</span> : null}
      </div>
    );
  };

  return (
    <SettingsAdmin
      active="site"
      actions={
        <>
          <button className="button" type="button" onClick={loadSettings} disabled={loading}>
            <RefreshCw size={16} aria-hidden="true" />
            刷新
          </button>
          <button className="button primary" type="button" onClick={saveSettings} disabled={saving || groups.length === 0 /* 还没有读到现在的设置，保存会把它们盖成默认值 */}>
            <Save size={16} aria-hidden="true" />
            保存设置
          </button>
        </>
      }
    >
      {error ? <p className="action-message error" role="alert">{error}</p> : null}
      {message ? <p className="action-message success" role="status">{message}</p> : null}

      <section className="panel admin-ops-panel" ref={formRef} onInput={() => problem && (setProblem(null), setError(""))}>
        <div className="panel-body form-stack">
          <div className="field-row">
            {field("siteTitle", "站点标题", "显示在页头、网页标题和发出的邮件里。", (props) => <WrapInput {...props} value={siteTitle} onChange={setSiteTitle} />)}
            {field("siteSubtitle", "站点副标题", "显示在页头的标题下面和登录页，也是分享链接时的说明。", (props) => <WrapInput {...props} value={siteSubtitle} onChange={setSiteSubtitle} />)}
          </div>
          <label className="switch-row admin-setting-switch">
            <input type="checkbox" checked={registrationEnabled} onChange={(event) => setRegistrationEnabled(event.target.checked)} />
            <span>
              <strong>开放注册</strong>
              <small>关闭后只能由管理员在账号管理页创建账号。</small>
            </span>
          </label>
          <div className="field-row">
            {field("creditUnit", "积分名称", "固定按 100 = ¥1 换算。", (props) => <input {...props} className="input" maxLength={10} value={creditUnit} onChange={(event) => setCreditUnit(event.target.value)} />)}
            {field("usdCnyRate", "美元兑人民币汇率", "用于建议价格和成本统计，修改后不影响已保存的价格。", (props) => <input {...props} className="input" type="number" min={0.1} step="any" value={usdCnyRate} onChange={(event) => setUsdCnyRate(Number(event.target.value))} />)}
            {field("priceMarkup", "加价倍数", "建议价 = 上游成本 × 汇率 × 加价倍数。", (props) => <input {...props} className="input" type="number" min={0.1} step="any" value={priceMarkup} onChange={(event) => setPriceMarkup(Number(event.target.value))} />)}
          </div>
          <label className="switch-row admin-setting-switch">
            <input type="checkbox" checked={creditShowYuan} onChange={(event) => setCreditShowYuan(event.target.checked)} />
            <span>
              <strong>向用户显示折合人民币</strong>
              <small>在价格和消费记录旁显示“≈¥”。</small>
            </span>
          </label>
          <div className="admin-settings-policy-row">
            <div className="field admin-settings-policy-field">
              <label htmlFor="registrationDefaultGroup">注册默认分组</label>
              <SelectMenu
                id="registrationDefaultGroup"
                value={registrationDefaultGroupId}
                options={groups.map((group) => ({ value: group.id, label: group.name }))}
                onChange={setRegistrationDefaultGroupId}
              />
              <span className="field-hint">新注册账号会加入该分组，生成额度跟随分组额度；账号额度保持为空，除非管理员单独覆盖。</span>
            </div>
            {field("imageRetentionDays", "图片自动删除天数", "填写 0 表示不自动删除历史图片。", (props) => <input {...props} className="input" type="number" min={0} max={3650} value={imageRetentionDays} onChange={(event) => setImageRetentionDays(Number(event.target.value))} />, "field admin-settings-policy-field")}
          </div>
        </div>
      </section>

      <SiteIconSettings />
    </SettingsAdmin>
  );
}
