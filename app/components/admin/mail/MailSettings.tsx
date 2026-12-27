"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { RefreshCw, Send } from "lucide-react";
import { useAccount } from "@/components/account-context";
import { ActionMessage, FeedbackProvider, useActionFeedback, useIsPending } from "@/components/action-feedback";
import { SettingsAdmin } from "@/components/admin/SettingsAdmin";
import { apiJson } from "@/components/client-api";
import { usePasswordConfirm } from "@/components/password-confirm";
import { DetailList, fullTime } from "@/components/recharge/recharge-shared";
import { reportFailure } from "@/components/session";
import { SelectMenu } from "@/components/ui/SelectMenu";
import { useUnsavedChangesGuard } from "@/components/ui/use-unsaved-guard";
import { WrapInput } from "@/components/ui/WrapInput";
import { emailCodeRules } from "@/lib/mail-types";
import type { AdminMailSettings, MailTestResult } from "@/lib/mail-types";
import { setMailAlert } from "./mail-alert";
import { applyPreset, changesAccount, codeBlocked, customPreset, draftOf, encryptionOptions, mailPatch, mailProblem, needsNewPassword, presetOf, presetOptions, withUsername } from "./mail-form";
import type { MailDraft, MailProblem } from "./mail-form";

const settingsPath = "/api/admin/mail/settings";

export function MailSettings() {
  const { user } = useAccount();
  const [saved, setSaved] = useState<AdminMailSettings | null>(null);
  const [draft, setDraft] = useState<MailDraft | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [problem, setProblem] = useState<MailProblem | null>(null);
  const [busy, setBusy] = useState(false);
  /** 测试邮件的收件地址，没有改过时是管理员自己的邮箱 */
  const [recipient, setRecipient] = useState<string | null>(null);
  const { confirm, dialog } = usePasswordConfirm();
  const { perform, report, state } = useActionFeedback();
  const formRef = useRef<HTMLElement | null>(null);
  const testTo = (recipient ?? user?.email ?? "").trim();

  const adopt = useCallback((settings: AdminMailSettings) => {
    setSaved(settings);
    setMailAlert(settings.alert);
  }, []);

  const load = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      const { settings } = await apiJson<{ settings: AdminMailSettings }>(settingsPath);
      adopt(settings);
      setDraft(draftOf(settings));
      setProblem(null);
      setError("");
      setMessage("");
    } catch (caught) {
      setError(reportFailure(caught, "发信设置没有加载出来"));
    } finally {
      setBusy(false);
    }
  }, [adopt]);
  useEffect(() => void load(), [load]);

  const patch = saved && draft ? mailPatch(saved, draft) : {};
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
      <SettingsAdmin active="mail" actions={<ReloadButton busy={busy} onClick={() => void load()} />}>
        {error ? <p className="action-message error" role="alert">{error}</p> : <p className="recharge-loading" role="status">正在加载…</p>}
      </SettingsAdmin>
    );
  }

  const set = (change: Partial<MailDraft>): void => {
    setDraft({ ...draft, ...change });
    setProblem(null);
    setMessage("");
    setError("");
    report(null);
  };

  async function save(): Promise<void> {
    if (!saved || !draft) {
      return;
    }
    setError("");
    setMessage("");
    report(null);
    const found = mailProblem(saved, draft);
    setProblem(found);
    if (found) {
      setError(found.text);
      return;
    }
    setBusy(true);
    try {
      const done = await confirm(
        {
          title: "确认修改发信设置",
          action: "确认修改",
          description: patch.codeRequired
            ? "开启之后，新用户要填写发到邮箱里的验证码才能注册。已有的账号不受影响。"
            : `验证码会从这个账号发出去，请确认它是你自己的。${testsOnSave ? `保存之前会先向 ${testTo} 发一封测试邮件，最多等 15 秒。` : ""}`,
        },
        (currentPassword) => apiJson<{ settings: AdminMailSettings }>(settingsPath, { method: "PUT", body: JSON.stringify({ ...patch, ...(testsOnSave && testTo ? { testTo } : {}), currentPassword }) }),
      );
      if (done) {
        const { settings } = done.value;
        adopt(settings);
        setDraft(draftOf(settings));
        setMessage(settings.codeRequired || settings.tested || settings.missing.length > 0 ? "发信设置已保存。" : "发信设置已保存。接下来请发送一封测试邮件，确认能用。");
      } else {
        setMessage("没有保存，修改还留在页面上。");
      }
    } catch (caught) {
      setError(reportFailure(caught, "发信设置没有保存成功", "没有收到结果，可能已经保存。请点“刷新”看现在的设置。"));
    } finally {
      setBusy(false);
    }
  }

  const sendTest = (): Promise<void> =>
    perform("mail-test", { pending: "正在发送，最多等 15 秒…", failure: "测试邮件没有发送成功" }, async () => {
      const { result, settings } = await apiJson<{ result: MailTestResult; settings: AdminMailSettings }>("/api/admin/mail/test", { method: "POST", body: JSON.stringify({ to: testTo }) });
      adopt(settings);
      if (!result.sent) {
        throw new Error(`没有发送成功：${result.reason}`);
      }
      return `已经发到 ${result.to}，${result.encrypted ? "连接是加密的" : "但这次连接没有加密"}。请到邮箱里确认收到了，也看看垃圾邮件。`;
    });

  const accountDirty = changesAccount(patch);
  /** 验证码开着时改发信账号，服务端会先测试再保存 */
  const testsOnSave = saved.codeRequired && draft.codeRequired && accountDirty;
  const blocked = codeBlocked(saved, patch);
  const preset = presetOf(draft);
  const passwordNeeded = needsNewPassword(saved, patch);

  const field = (name: keyof MailDraft, label: string, hint: ReactNode, control: (props: { id: string; "aria-invalid": boolean; "aria-describedby": string }) => ReactNode): ReactNode => {
    const id = `mail-${name}`;
    const text = problem?.field === name ? problem.text : "";
    return (
      <div className="field" data-field={name}>
        <label htmlFor={id}>{label}</label>
        {control({ id, "aria-invalid": text !== "", "aria-describedby": `${id}-hint` })}
        {text || hint ? <span id={`${id}-hint`} className={text ? "field-hint error-text" : "field-hint"}>{text || hint}</span> : null}
      </div>
    );
  };

  return (
    <SettingsAdmin
      active="mail"
      actions={
        <>
          <ReloadButton busy={busy} onClick={() => (!dirty || window.confirm("有未保存的修改，刷新后会丢失。确定刷新吗？")) && void load()} />
          <button className="button primary" type="button" onClick={() => void save()} disabled={busy || !dirty}>{busy ? "请稍候" : "保存设置"}</button>
        </>
      }
    >
      {error ? <p className="action-message error" role="alert">{error}</p> : null}
      {message ? <p className="action-message success" role="status">{message}</p> : null}
      {saved.alert ? <p className="action-message error" role="alert">{saved.alert}</p> : null}

      <FeedbackProvider value={state}>
        <section className="panel admin-ops-panel" ref={formRef}>
          <div className="panel-body form-stack">
            <div className="settings-subsection mail-first">
              <h3>1. 发信账号（SMTP）</h3>
              <div className="field">
                <label htmlFor="mail-preset">常用服务商</label>
                <SelectMenu id="mail-preset" value={preset?.key ?? customPreset} options={presetOptions} onChange={(key) => set(applyPreset(draft, key))} />
                <span className="field-hint">{preset?.hint ?? "选一家可以自动填好服务器、端口和加密方式，也可以自己填。"}</span>
              </div>
              <div className="field-row mail-server">
                {field("host", "SMTP 服务器", "", (props) => <WrapInput {...props} value={draft.host} inputMode="url" autoCapitalize="off" autoComplete="off" spellCheck={false} placeholder="smtp.example.com" onChange={(host) => set({ host })} />)}
                {field("port", "端口", "", (props) => <input {...props} className="input" inputMode="numeric" autoComplete="off" value={draft.port} onChange={(event) => set({ port: event.target.value })} />)}
                <div className="field">
                  <label htmlFor="mail-encryption">加密方式</label>
                  <SelectMenu id="mail-encryption" value={draft.encryption} options={encryptionOptions} onChange={(value) => set({ encryption: value as MailDraft["encryption"] })} />
                </div>
              </div>
              {["25", "465", "587", "2525"].includes(draft.port.trim()) ? (
                <p className="field-hint">不少云服务器封了 25、465、587、2525 端口。测试时提示连接超时，可以换成 Resend 的 2465 端口，或阿里云邮件推送的 80 端口。</p>
              ) : null}
              <div className="field-row">
                {field("username", "账号", "", (props) => <WrapInput {...props} value={draft.username} name="smtp-username" autoCapitalize="off" autoComplete="off" spellCheck={false} placeholder="多半就是完整的邮箱地址" onChange={(username) => set(withUsername(draft, username))} />)}
                {field("password", passwordNeeded ? "密码或授权码（改了服务器，必须重新填写）" : "密码或授权码", saved.passwordConfigured ? "已经设置，不会显示出来。" : "还没有设置。", (props) => (
                  // 不用密码框：浏览器的密码管理器会把登录密码填进来
                  <input {...props} className="input masked-input" type="text" name="smtp-password" autoCapitalize="off" autoComplete="off" spellCheck={false} data-1p-ignore data-lpignore="true" data-bwignore value={draft.password} placeholder={saved.passwordConfigured && !passwordNeeded ? "留空表示不修改" : "服务商给的授权码或密码"} onChange={(event) => set({ password: event.target.value })} />
                ))}
              </div>
              <div className="field-row">
                {field("fromEmail", "发件邮箱", preset?.key === "resend" ? "收件人看到的发件地址，要属于在 Resend 验证过的域名。" : "收件人看到的发件地址，多半要与账号相同。", (props) => <WrapInput {...props} value={draft.fromEmail} inputMode="email" autoCapitalize="off" autoComplete="off" spellCheck={false} placeholder="noreply@example.com" onChange={(fromEmail) => set({ fromEmail })} />)}
                {field("fromName", "发件人名称（可选）", "不填就用站点标题。", (props) => <WrapInput {...props} value={draft.fromName} maxLength={60} autoComplete="off" onChange={(fromName) => set({ fromName })} />)}
              </div>
            </div>

            <div className="settings-subsection">
              <h3>2. 发送测试邮件</h3>
              <div className="field">
                <label htmlFor="mail-test-to">收件地址</label>
                <div className="field-with-button">
                  <WrapInput id="mail-test-to" value={recipient ?? user?.email ?? ""} inputMode="email" autoCapitalize="off" autoComplete="off" spellCheck={false} onChange={setRecipient} />
                  <TestButton disabled={busy || testTo === "" || accountDirty || saved.missing.length > 0} onClick={() => void sendTest()} />
                </div>
                {accountDirty || saved.missing.length > 0 ? <span className="field-hint">{accountDirty ? "发信账号有未保存的修改，请先保存再测试。" : `请先填写并保存：${saved.missing.join("、")}。`}</span> : null}
              </div>
              <ActionMessage anchor="mail-test" />
              <MailStatus settings={saved} />
            </div>

            <div className="settings-subsection">
              <h3>3. 注册验证码</h3>
              <label className="switch-row admin-setting-switch mail-switch" data-field="codeRequired">
                <input type="checkbox" checked={draft.codeRequired} disabled={blocked !== null && !draft.codeRequired} onChange={(event) => set({ codeRequired: event.target.checked })} />
                <span>
                  <strong>注册需要邮箱验证码</strong>
                  <small>{saved.codeRequired ? "现在已开启，新用户要填写发到邮箱里的验证码才能注册。" : `现在没有开启。开启后，新用户要先收到 ${emailCodeRules.digits} 位数字的验证码才能注册，已有的账号不受影响。`}</small>
                </span>
              </label>
              {blocked ? <p className="action-message warning">{blocked}</p> : null}
              {field("allowedDomains", "只允许这些邮箱域名注册（可选）", "用逗号隔开，例如 qq.com，163.com。不填表示不限制。没有开启验证码时也有效，管理员新建账号不受限制。", (props) => (
                <WrapInput {...props} value={draft.allowedDomains} autoCapitalize="off" autoComplete="off" spellCheck={false} placeholder="不限制" onChange={(allowedDomains) => set({ allowedDomains })} />
              ))}
              {field("dailyLimit", "全站每天最多发多少封验证码邮件", `防止有人恶意刷光发信额度，按最近 24 小时算。同一个邮箱 ${emailCodeRules.resendSeconds} 秒内只能发一次、每小时最多 ${emailCodeRules.perHour} 次。`, (props) => (
                <input {...props} className="input" inputMode="numeric" autoComplete="off" value={draft.dailyLimit} onChange={(event) => set({ dailyLimit: event.target.value })} />
              ))}
            </div>

            {dirty ? (
              <div className="unsaved-notice" role="status">
                <div>
                  <strong>有未保存的修改</strong>
                  <span className={error ? "error" : undefined}>{error || (testsOnSave ? `保存时会先用新的设置向 ${testTo || "你的邮箱"} 发一封测试邮件，成功才会保存。` : "保存后才会生效。")}</span>
                </div>
                <button className="button primary" type="button" onClick={() => void save()} disabled={busy}>{busy ? "请稍候" : "保存设置"}</button>
              </div>
            ) : null}
          </div>
        </section>
      </FeedbackProvider>
      {dialog}
    </SettingsAdmin>
  );
}

const ReloadButton = ({ busy, onClick }: { busy: boolean; onClick: () => void }) => (
  <button className="button" type="button" onClick={onClick} disabled={busy}><RefreshCw size={16} aria-hidden="true" />刷新</button>
);

function TestButton({ disabled, onClick }: { disabled: boolean; onClick: () => void }) {
  const pending = useIsPending("mail-test");
  return <button className="button" type="button" onClick={onClick} disabled={disabled || pending}><Send size={16} aria-hidden="true" />{pending ? "正在发送" : "发送测试邮件"}</button>;
}

/** 发信现在好不好用 */
function MailStatus({ settings: { dailyLimit, lastFailure, lastSuccessAt, missing, sentLast24h, tested } }: { settings: AdminMailSettings }) {
  return (
    <DetailList
      items={[
        ["现在这套设置", tested ? `${fullTime(tested.at)} 测试成功，${tested.encrypted ? "连接已加密" : "连接没有加密，密码会明文传输"}` : missing.length > 0 ? "还没有填写完整" : "还没有测试成功过"],
        ["最近一次成功", lastSuccessAt ? fullTime(lastSuccessAt) : "还没有"],
        ["最近一次失败", lastFailure ? `${fullTime(lastFailure.at)}，${lastFailure.reason}` : "没有"],
        ["最近 24 小时", `发了 ${sentLast24h} 封验证码邮件，上限 ${dailyLimit}`],
      ]}
    />
  );
}
