"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useAccount } from "@/components/account-context";
import { SecurityPanel } from "@/components/admin/SecurityPanel";
import { apiJson } from "@/components/client-api";
import { usePasswordConfirm } from "@/components/password-confirm";
import { reportFailure } from "@/components/session";
import { Drawer } from "@/components/ui/Drawer";
import { useUnsavedChangesGuard } from "@/components/ui/use-unsaved-guard";
import { WrapInput } from "@/components/ui/WrapInput";
import type { AdminRedeemSettings } from "@/lib/redeem-types";
import { draftOfSettings, redeemSettingsPatch, redeemSettingsProblem } from "./forms";
import type { SettingsDraft } from "./forms";
import { ReloadButton, RedeemAdmin } from "./RedeemAdmin";

const settingsPath = "/api/admin/redeem/settings";

export function RedeemSettings() {
  const { creditUnit, refreshSite } = useAccount();
  const { confirm, dialog } = usePasswordConfirm();
  const [saved, setSaved] = useState<AdminRedeemSettings | null>(null);
  const [draft, setDraft] = useState<SettingsDraft | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [problem, setProblem] = useState<ReturnType<typeof redeemSettingsProblem>>(null);
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0);
  /** 关闭之前要说明还有多少张没有兑换；null 表示没有在问，张数查不到时是 undefined */
  const [closing, setClosing] = useState<{ active: number | undefined } | null>(null);
  const formRef = useRef<HTMLElement | null>(null);

  const adopt = useCallback((settings: AdminRedeemSettings) => {
    setSaved(settings);
    setDraft(draftOfSettings(settings));
    setProblem(null);
    setVersion((value) => value + 1);
  }, []);
  const load = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      adopt((await apiJson<{ settings: AdminRedeemSettings }>(settingsPath)).settings);
      setError("");
      setMessage("");
    } catch (caught) {
      setError(reportFailure(caught, "卡密设置没有加载出来"));
    } finally {
      setBusy(false);
    }
  }, [adopt]);
  useEffect(() => void load(), [load]);

  const patch = saved && draft ? redeemSettingsPatch(saved, draft) : {};
  const wrong = draft ? redeemSettingsProblem(draft) : null;
  const dirty = Object.keys(patch).length > 0 || wrong !== null;
  useUnsavedChangesGuard(dirty);

  useEffect(() => {
    if (problem) {
      const field = formRef.current?.querySelector<HTMLElement>(`[data-field="${problem.field}"]`);
      field?.scrollIntoView({ block: "center", behavior: "smooth" });
      field?.querySelector<HTMLElement>("input, textarea")?.focus({ preventScroll: true });
    }
  }, [problem]);

  if (!saved || !draft) {
    return (
      <RedeemAdmin active="settings" actions={<ReloadButton busy={busy} onClick={() => void load()} />}>
        {error ? <p className="action-message error" role="alert">{error}</p> : <p className="recharge-loading" role="status">正在加载…</p>}
      </RedeemAdmin>
    );
  }

  const set = (change: Partial<SettingsDraft>): void => {
    setDraft({ ...draft, ...change });
    setProblem(null);
    setMessage("");
    setError("");
  };

  async function submit(): Promise<void> {
    setClosing(null);
    setBusy(true);
    setError("");
    try {
      const done = await confirm(
        { title: "确认修改购买链接或说明", action: "确认修改", description: "用户会照着购买链接和说明去付钱，请确认它们是你自己的。" },
        (currentPassword) => apiJson<{ settings: AdminRedeemSettings }>(settingsPath, { method: "PUT", body: JSON.stringify({ ...patch, currentPassword }) }),
      );
      if (done) {
        adopt(done.value.settings);
        setMessage("卡密设置已保存。");
        refreshSite(); // 各处的入口跟着出现或消失
      } else {
        setMessage("没有保存，修改还留在页面上。");
      }
    } catch (caught) {
      setError(reportFailure(caught, "卡密设置没有保存成功", "没有收到结果，可能已经保存。请点“刷新”看现在的设置。"));
    } finally {
      setBusy(false);
    }
  }

  async function save(): Promise<void> {
    setMessage("");
    setProblem(wrong);
    if (wrong) {
      setError(wrong.text);
      return;
    }
    if (patch.enabled === false) {
      setBusy(true);
      const active = await apiJson<{ total: number }>("/api/admin/redeem/codes?status=active&pageSize=1").then(({ total }) => total, () => undefined);
      setBusy(false);
      setClosing({ active });
      return;
    }
    await submit();
  }

  const field = (name: keyof SettingsDraft, label: string, hint: string, control: (props: { id: string; "aria-invalid": boolean; "aria-describedby": string }) => ReactNode): ReactNode => {
    const id = `redeem-${name}`;
    const text = problem?.field === name ? problem.text : "";
    return (
      <div className="field" data-field={name}>
        <label htmlFor={id}>{label}</label>
        {control({ id, "aria-invalid": text !== "", "aria-describedby": `${id}-hint` })}
        <span id={`${id}-hint`} className={text ? "field-hint error-text" : "field-hint"}>{text || hint}</span>
      </div>
    );
  };

  return (
    <RedeemAdmin
      active="settings"
      actions={
        <>
          <ReloadButton busy={busy} onClick={() => (!dirty || window.confirm("有未保存的修改，刷新后会丢失。确定刷新吗？")) && void load()} />
          <button className="button primary" type="button" onClick={() => void save()} disabled={busy || !dirty}>{busy ? "请稍候" : "保存设置"}</button>
        </>
      }
    >
      {error ? <p className="action-message error" role="alert">{error}</p> : null}
      {message ? <p className="action-message success" role="status">{message}</p> : null}
      <SecurityPanel version={version} />
      <section className="panel admin-ops-panel" ref={formRef}>
        <div className="panel-body form-stack">
          <label className="switch-row admin-setting-switch" data-field="enabled">
            <input type="checkbox" checked={draft.enabled} onChange={(event) => set({ enabled: event.target.checked })} />
            <span>
              <strong>开启卡密兑换</strong>
              <small>{saved.enabled ? "现在已开启，用户在充值页兑换。" : "现在没有开启，用户不能兑换，也不能用接口生成新的卡密。"}</small>
            </span>
          </label>
          <div className="settings-subsection">
            <h3>用户看到的内容</h3>
            {field("purchaseUrl", "购买链接（可选）", "发卡网店铺的地址，用户点“购买卡密”时在新窗口打开。不填就不显示。", (props) => (
              <WrapInput {...props} value={draft.purchaseUrl} inputMode="url" autoCapitalize="off" autoComplete="off" spellCheck={false} maxLength={500} placeholder="https://shop.example.com/abc" onChange={(purchaseUrl) => set({ purchaseUrl })} />
            ))}
            {field("description", "说明（可选）", "显示在兑换框下面，换行会保留，最多 500 字。", (props) => (
              <textarea {...props} className="textarea" rows={4} maxLength={500} value={draft.description} onChange={(event) => set({ description: event.target.value })} />
            ))}
          </div>
          <div className="settings-subsection">
            <h3>上限</h3>
            <div className="field-row">
              {field("maxQuantity", "一次最多生成或添加多少张", "防止手误，1 到 5000。", (props) => <input {...props} className="input" inputMode="numeric" autoComplete="off" value={draft.maxQuantity} onChange={(event) => set({ maxQuantity: event.target.value })} />)}
              {field("maxCreditsPerCode", `一张最多多少${creditUnit}`, "接口生成的也受它限制，1 到 10000000。", (props) => <input {...props} className="input" inputMode="numeric" autoComplete="off" value={draft.maxCreditsPerCode} onChange={(event) => set({ maxCreditsPerCode: event.target.value })} />)}
            </div>
          </div>
          {dirty ? (
            <div className="unsaved-notice" role="status">
              <div><strong>有未保存的修改</strong><span className={error ? "error" : undefined}>{error || "保存后才会生效。"}</span></div>
              <button className="button primary" type="button" onClick={() => void save()} disabled={busy}>{busy ? "请稍候" : "保存设置"}</button>
            </div>
          ) : null}
        </div>
      </section>
      <Drawer center open={closing !== null} title="关闭卡密兑换" onClose={() => setClosing(null)}>
        <p className="action-message error">
          还有{closing?.active === undefined ? "一些" : ` ${closing.active} 张`}没有兑换，其中可能有已经卖出的。关闭后买家立即不能兑换，有效期照常计算，不会顺延。
        </p>
        <p className="dialog-text">只想停止销售，请到发卡网下架，或停用接口密钥。</p>
        <div className="dialog-actions">
          <button className="button" type="button" onClick={() => setClosing(null)}>不关闭</button>
          <button className="button danger" type="button" onClick={() => void submit()}>确定关闭</button>
        </div>
      </Drawer>
      {dialog}
    </RedeemAdmin>
  );
}
