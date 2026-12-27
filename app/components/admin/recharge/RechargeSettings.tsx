"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { RefreshCw, Trash2 } from "lucide-react";
import { useAccount } from "@/components/account-context";
import { SecurityPanel } from "@/components/admin/SecurityPanel";
import { apiJson } from "@/components/client-api";
import { usePasswordConfirm } from "@/components/password-confirm";
import { CopyButton } from "@/components/recharge/recharge-shared";
import { reportFailure } from "@/components/session";
import { useUnsavedChangesGuard } from "@/components/ui/use-unsaved-guard";
import { WrapInput } from "@/components/ui/WrapInput";
import type { AdminRechargeSettings } from "@/lib/recharge-types";
import { RechargeAdmin } from "./RechargeAdmin";
import { draftOf, isOtherOrigin, needsNewKey, settingsPatch, settingsProblem, titlePlaceholders } from "./settings-form";
import type { SettingsDraft, SettingsProblem } from "./settings-form";
import { SettingChanges } from "./SettingChanges";

interface SettingsResponse {
  settings: AdminRechargeSettings;
}

const settingsPath = "/api/admin/recharge/settings";

export function RechargeSettings() {
  const { refreshSite } = useAccount();
  const [saved, setSaved] = useState<AdminRechargeSettings | null>(null);
  const [draft, setDraft] = useState<SettingsDraft | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [problem, setProblem] = useState<SettingsProblem | null>(null);
  const [busy, setBusy] = useState(false);
  const [version, setVersion] = useState(0); // 保存后重新读取修改记录
  const { confirm, dialog } = usePasswordConfirm();
  const formRef = useRef<HTMLDivElement | null>(null);

  const adopt = useCallback((settings: AdminRechargeSettings) => {
    setSaved(settings);
    setDraft(draftOf(settings));
    setProblem(null);
    setVersion((value) => value + 1);
  }, []);

  const load = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      adopt((await apiJson<SettingsResponse>(settingsPath)).settings);
      setError("");
      setMessage("");
    } catch (caught) {
      setError(reportFailure(caught, "支付设置没有加载出来"));
    } finally {
      setBusy(false);
    }
  }, [adopt]);
  useEffect(() => void load(), [load]);

  const patch = saved && draft ? settingsPatch(saved, draft) : {};
  const dirty = Object.keys(patch).length > 0;
  useUnsavedChangesGuard(dirty);

  // 出错的那一项可能在屏幕外
  useEffect(() => {
    if (problem) {
      const field = formRef.current?.querySelector<HTMLElement>(`[data-field="${problem.field}"]`);
      field?.scrollIntoView({ block: "center", behavior: "smooth" });
      field?.querySelector<HTMLElement>("input, textarea")?.focus({ preventScroll: true });
    }
  }, [problem]);

  if (!saved || !draft) {
    return (
      <RechargeAdmin active="settings" actions={<ReloadButton busy={busy} onClick={() => void load()} />}>
        {error ? <p className="action-message error" role="alert">{error}</p> : <p className="recharge-loading" role="status">正在加载…</p>}
      </RechargeAdmin>
    );
  }

  const set = (change: Partial<SettingsDraft>): void => {
    setDraft({ ...draft, ...change });
    setProblem(null);
    setMessage("");
  };

  async function save(): Promise<void> {
    if (!saved || !draft) {
      return;
    }
    setError("");
    setMessage("");
    const found = settingsProblem(saved, draft);
    setProblem(found);
    if (found) {
      setError(found.text);
      return;
    }
    setBusy(true);
    try {
      const done = await confirm(
        {
          title: "确认修改支付设置",
          action: "确认修改",
          description: patch.enabled ? "开启之后，用户就能付款充值。请确认收款账户是你自己的。" : "修改收款账户之后，用户付的钱会进入新的账户。请确认网关、商户号和密钥是你自己的。",
        },
        (currentPassword) => apiJson<SettingsResponse>(settingsPath, { method: "PUT", body: JSON.stringify({ ...patch, currentPassword }) }),
      );
      if (done) {
        adopt(done.value.settings);
        setMessage("支付设置已保存。");
        refreshSite(); // 各处的充值入口跟着出现或消失
      } else {
        setMessage("没有保存，修改还留在页面上。");
      }
    } catch (caught) {
      setError(reportFailure(caught, "支付设置没有保存成功", "没有收到结果，可能已经保存。请点“刷新”看现在的设置。"));
    } finally {
      setBusy(false);
    }
  }

  const problemOf = (field: keyof SettingsDraft): string => (problem?.field === field ? problem.text : "");
  const keyRequired = needsNewKey(saved, draft);

  return (
    <RechargeAdmin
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
              <strong>开启自助充值</strong>
              <small>{saved.enabled ? "现在已开启。关闭后不能再下新的订单，已经付过款的仍会到账。" : "现在没有开启，用户看不到充值入口。"}</small>
            </span>
          </label>
          {saved.missing.length > 0 ? <NoticeList tone="warning" title="开启前还缺少：" items={saved.missing} /> : null}
          {saved.warnings.length > 0 ? <NoticeList tone="warning" title="需要留意：" items={saved.warnings} /> : null}

          <div className="settings-subsection">
            <h3>收款账户</h3>
            <Field name="gatewayUrl" label="网关地址" hint="支付平台给的接口地址，建议用 https。" problem={problemOf("gatewayUrl")}>
              {(props) => <WrapInput {...props} value={draft.gatewayUrl} inputMode="url" autoCapitalize="off" autoComplete="off" spellCheck={false} placeholder="https://pay.example.com" onChange={(gatewayUrl) => set({ gatewayUrl })} />}
            </Field>
            <div className="field-row">
              <Field name="merchantId" label="商户号（PID）" hint="支付平台给的商户编号。" problem={problemOf("merchantId")}>
                {(props) => <input {...props} className="input" value={draft.merchantId} autoCapitalize="off" autoComplete="off" spellCheck={false} onChange={(event) => set({ merchantId: event.target.value })} />}
              </Field>
              <Field
                name="merchantKey"
                label={keyRequired ? "商户密钥（改了网关地址，必须重新填写）" : "商户密钥"}
                hint={saved.merchantKeyConfigured ? "已经配置，不会显示出来。" : "还没有配置。"}
                problem={problemOf("merchantKey")}
              >
                {/* 不用密码框：浏览器的密码管理器会把登录密码填进来，保存后就成了密钥 */}
                {(props) => <input {...props} className="input masked-input" type="text" value={draft.merchantKey} name="merchant-key" autoCapitalize="off" autoComplete="off" spellCheck={false} data-1p-ignore data-lpignore="true" data-bwignore placeholder={saved.merchantKeyConfigured && !keyRequired ? "留空表示不修改" : "填写支付平台给的密钥"} onChange={(event) => set({ merchantKey: event.target.value })} />}
              </Field>
            </div>
          </div>

          <CallbackAddresses settings={saved} />

          <div className="settings-subsection" data-field="methods">
            <h3>支付方式</h3>
            <MethodsEditor methods={draft.methods} onChange={(methods) => set({ methods })} />
            {problemOf("methods") ? <span className="field-hint error-text">{problemOf("methods")}</span> : null}
          </div>

          <div className="settings-subsection">
            <h3>金额和标题</h3>
            <Field name="presets" label="预设金额（元）" hint="用逗号隔开，最多 12 个，按从小到大显示。" problem={problemOf("presets")}>
              {(props) => <WrapInput {...props} value={draft.presets} inputMode="decimal" autoComplete="off" placeholder="10，30，50，100" onChange={(presets) => set({ presets })} />}
            </Field>
            <div className="field-row">
              <Field name="minAmount" label="最小金额（元）" problem={problemOf("minAmount")}>
                {(props) => <input {...props} className="input" inputMode="decimal" autoComplete="off" value={draft.minAmount} onChange={(event) => set({ minAmount: event.target.value })} />}
              </Field>
              <Field name="maxAmount" label="最大金额（元）" problem={problemOf("maxAmount")}>
                {(props) => <input {...props} className="input" inputMode="decimal" autoComplete="off" value={draft.maxAmount} onChange={(event) => set({ maxAmount: event.target.value })} />}
              </Field>
            </div>
            <Field name="titleTemplate" label="订单标题" hint={`付款页上显示的商品名。可以使用：${titlePlaceholders.map(([name, meaning]) => `${name} ${meaning}`).join("，")}。`} problem={problemOf("titleTemplate")}>
              {(props) => <WrapInput {...props} value={draft.titleTemplate} maxLength={60} onChange={(titleTemplate) => set({ titleTemplate })} />}
            </Field>
          </div>

          {dirty ? (
            <div className="unsaved-notice" role="status">
              <div>
                <strong>有未保存的修改</strong>
                <span className={error ? "error" : undefined}>{error || "保存后才会生效。"}</span>
              </div>
              <button className="button primary" type="button" onClick={() => void save()} disabled={busy}>{busy ? "请稍候" : "保存设置"}</button>
            </div>
          ) : null}
        </div>
      </section>

      <SettingChanges version={version} />
      {dialog}
    </RechargeAdmin>
  );
}

const ReloadButton = ({ busy, onClick }: { busy: boolean; onClick: () => void }) => (
  <button className="button" type="button" onClick={onClick} disabled={busy}><RefreshCw size={16} aria-hidden="true" />刷新</button>
);

function Field({ name, label, hint, problem, children }: {
  name: keyof SettingsDraft;
  label: string;
  hint?: string;
  problem: string;
  children: (props: { id: string; "aria-invalid": boolean; "aria-describedby": string }) => ReactNode;
}) {
  const id = `recharge-${name}`;
  return (
    <div className="field" data-field={name}>
      <label htmlFor={id}>{label}</label>
      {children({ id, "aria-invalid": problem !== "", "aria-describedby": `${id}-hint` })}
      <span id={`${id}-hint`} className={problem ? "field-hint error-text" : "field-hint"}>{problem || hint}</span>
    </div>
  );
}

function NoticeList({ title, tone, items }: { title: string; tone: "warning" | "error"; items: string[] }) {
  return (
    <div className={`action-message ${tone}`}>
      <strong>{title}</strong>
      <ul className="dialog-list">{items.map((item) => <li key={item}>{item}</li>)}</ul>
    </div>
  );
}

/** 平台把付款通知和付完款的用户送到这两个地址。它们由服务器配置生成，填错了只有这里看得出来 */
function CallbackAddresses({ settings: { notifyUrl, returnUrl } }: { settings: AdminRechargeSettings }) {
  const [origin, setOrigin] = useState<string | null>(null);
  useEffect(() => setOrigin(window.location.origin), []);
  return (
    <div className="settings-subsection">
      <h3>支付平台使用的地址</h3>
      <p className="field-hint">由服务器上的 APP_BASE_URL 生成，请核对是不是本站的地址。</p>
      {([["付款通知地址", notifyUrl], ["付款后跳回地址", returnUrl]] as const).map(([label, address]) => (
        <div className="address-row" key={label}>
          <span>{label}</span>
          {address ? <><code>{address}</code><CopyButton text={address}>复制</CopyButton></> : <strong className="error-text">未配置</strong>}
        </div>
      ))}
      {notifyUrl && origin && isOtherOrigin(notifyUrl, origin) ? (
        <p className="action-message error" role="alert">付款通知会发到另一个地址，付款不会自动到账，请检查 APP_BASE_URL。（从 localhost 或 SSH 隧道打开后台时，不同是正常的。）</p>
      ) : null}
    </div>
  );
}

function MethodsEditor({ methods, onChange }: { methods: SettingsDraft["methods"]; onChange: (methods: SettingsDraft["methods"]) => void }) {
  const edit = (index: number, change: Partial<SettingsDraft["methods"][number]>): void => onChange(methods.map((method, position) => (position === index ? { ...method, ...change } : method)));
  return (
    <>
      <div className="method-list">
        {methods.map((method, index) => (
          <div className="method-row" key={index}>
            <label className="check-row">
              <input type="checkbox" checked={method.enabled} onChange={(event) => edit(index, { enabled: event.target.checked })} />
              <span>{method.enabled ? "已开启" : "已关闭"}</span>
            </label>
            <label className="field"><span>显示名称</span><WrapInput maxLength={20} value={method.label} onChange={(label) => edit(index, { label })} /></label>
            <label className="field"><span>代码</span><WrapInput maxLength={30} autoCapitalize="off" autoComplete="off" spellCheck={false} value={method.type} onChange={(type) => edit(index, { type })} /></label>
            <button className="icon-button danger" type="button" aria-label={`删除${method.label || "这种支付方式"}`} title="删除" disabled={methods.length <= 1} onClick={() => onChange(methods.filter((_, position) => position !== index))}><Trash2 size={16} aria-hidden="true" /></button>
          </div>
        ))}
      </div>
      <div className="button-row">
        <button className="button" type="button" disabled={methods.length >= 10} onClick={() => onChange([...methods, { type: "", label: "", enabled: true }])}>增加支付方式</button>
        <span className="field-hint">代码要与支付平台的一致，区分大小写，例如 alipay、wxpay、qqpay。</span>
      </div>
    </>
  );
}
