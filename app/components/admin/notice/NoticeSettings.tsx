"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { useAccount } from "@/components/account-context";
import { SettingsAdmin } from "@/components/admin/SettingsAdmin";
import { ApiError, apiJson } from "@/components/client-api";
import { defaultNoticeTitle, NoticeBar, NoticeBody, NoticeDialog } from "@/components/notice/SiteNotice";
import { fullTime } from "@/components/recharge/recharge-shared";
import { reportFailure } from "@/components/session";
import { SelectMenu } from "@/components/ui/SelectMenu";
import { useUnsavedChangesGuard } from "@/components/ui/use-unsaved-guard";
import { WrapInput } from "@/components/ui/WrapInput";
import { cleanLine, cleanText, countChars, noticeLimits } from "@/lib/notice-types";
import type { AdminNotice } from "@/lib/notice-types";
import { audienceOptions, displayOptions, draftOf, levelOptions, noticePatch, noticeProblem, previewOf, refusedField } from "./notice-form";
import type { NoticeDraft, NoticeProblem } from "./notice-form";

const noticePath = "/api/admin/notice";

export function NoticeSettings() {
  const { refreshSite } = useAccount();
  const [saved, setSaved] = useState<AdminNotice | null>(null);
  const [draft, setDraft] = useState<NoticeDraft | null>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [problem, setProblem] = useState<NoticeProblem | null>(null);
  const [busy, setBusy] = useState(false);
  const formRef = useRef<HTMLElement | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setBusy(true);
    try {
      const { notice } = await apiJson<{ notice: AdminNotice }>(noticePath);
      setSaved(notice);
      setDraft(draftOf(notice));
      setProblem(null);
      setError("");
      setMessage("");
    } catch (caught) {
      setError(reportFailure(caught, "公告没有加载出来"));
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => void load(), [load]);

  const dirty = saved !== null && draft !== null && Object.keys(noticePatch(saved, draft)).length > 0;
  useUnsavedChangesGuard(dirty);

  // 出错的那一格可能在屏幕外
  useEffect(() => {
    if (problem) {
      const field = formRef.current?.querySelector<HTMLElement>(`[data-field="${problem.field}"]`);
      field?.scrollIntoView({ block: "center", behavior: "smooth" });
      field?.querySelector<HTMLElement>("input, textarea")?.focus({ preventScroll: true });
    }
  }, [problem]);

  if (!saved || !draft) {
    return (
      <SettingsAdmin active="notice" actions={<ReloadButton busy={busy} onClick={() => void load()} />}>
        {error ? <p className="action-message error" role="alert">{error}</p> : <p className="recharge-loading" role="status">正在加载…</p>}
      </SettingsAdmin>
    );
  }

  const set = (change: Partial<NoticeDraft>): void => {
    setDraft({ ...draft, ...change });
    setProblem(null);
    setMessage("");
    setError("");
  };

  async function save(): Promise<void> {
    if (!saved || !draft) {
      return;
    }
    setMessage("");
    // 只填了日期没填时间时，输入框给出的值是空的，不能当成没有填
    const isIncomplete = formRef.current?.querySelector<HTMLInputElement>("#notice-expires")?.validity.badInput ?? false;
    const found = noticeProblem(saved, isIncomplete ? { ...draft, expires: "incomplete" } : draft);
    setProblem(found);
    setError(found?.text ?? "");
    if (found) {
      return;
    }
    setBusy(true);
    try {
      const { notice } = await apiJson<{ notice: AdminNotice }>(noticePath, { method: "PUT", body: JSON.stringify(noticePatch(saved, draft)) });
      setSaved(notice);
      setDraft(draftOf(notice));
      setMessage(notice.enabled ? "公告已保存。访客下次打开或切回网站时就能看到。" : "公告已保存，现在没有显示。");
      refreshSite();
    } catch (caught) {
      const text = reportFailure(caught, "公告没有保存成功", "没有收到结果，可能已经保存。请点“刷新”看现在的设置。");
      const field = refusedField(caught instanceof ApiError ? caught.code : null);
      setProblem(field && { field, text });
      setError(text);
    } finally {
      setBusy(false);
    }
  }

  const field = (name: keyof NoticeDraft, label: string, hint: ReactNode, control: (props: { id: string; "aria-invalid": boolean; "aria-describedby": string }) => ReactNode): ReactNode => {
    const id = `notice-${name}`;
    const text = problem?.field === name ? problem.text : "";
    return (
      <div className="field" data-field={name}>
        <label htmlFor={id}>{label}</label>
        {control({ id, "aria-invalid": text !== "", "aria-describedby": `${id}-hint` })}
        <span id={`${id}-hint`} className={text ? "field-hint error-text" : "field-hint"}>{text || hint}</span>
      </div>
    );
  };

  const state = !saved.enabled
    ? "现在没有显示。"
    : saved.expired
      ? "已经到期，现在不再显示。"
      : `现在正在显示，${saved.audience === "all" ? "所有人" : "登录用户"}都能看到${saved.expiresAt ? `，到 ${fullTime(saved.expiresAt)} 为止` : ""}。`;

  return (
    <SettingsAdmin
      active="notice"
      actions={
        <>
          <ReloadButton busy={busy} onClick={() => (!dirty || window.confirm("有未保存的修改，刷新后会丢失。确定刷新吗？")) && void load()} />
          <button className="button primary" type="button" onClick={() => void save()} disabled={busy || !dirty}>{busy ? "请稍候" : "保存公告"}</button>
        </>
      }
    >
      {error ? <p className="action-message error" role="alert">{error}</p> : null}
      {message ? <p className="action-message success" role="status">{message}</p> : null}

      <section className="panel admin-ops-panel" ref={formRef}>
        <div className="panel-body form-stack">
          <label className="switch-row admin-setting-switch mail-switch" data-field="enabled">
            <input type="checkbox" checked={draft.enabled} onChange={(event) => set({ enabled: event.target.checked })} />
            <span>
              <strong>显示公告</strong>
              <small>{state}</small>
            </span>
          </label>
          {field("title", "标题（可选）", `${countChars(cleanLine(draft.title))} / ${noticeLimits.title} 字`, (props) => <WrapInput {...props} value={draft.title} autoComplete="off" onChange={(title) => set({ title })} />)}
          {field("content", "内容", `${countChars(cleanText(draft.content))} / ${noticeLimits.content} 字。只有文字，保留换行；http:// 和 https:// 开头的网址会自动变成链接。`, (props) => (
            <textarea {...props} className="textarea" rows={6} value={draft.content} onChange={(event) => set({ content: event.target.value })} />
          ))}
          <div className="field-row">
            <div className="field">
              <label htmlFor="notice-level">级别</label>
              <SelectMenu id="notice-level" value={draft.level} options={levelOptions} onChange={(value) => set({ level: value as NoticeDraft["level"] })} />
            </div>
            <div className="field">
              <label htmlFor="notice-display">展示方式</label>
              <SelectMenu id="notice-display" value={draft.display} options={displayOptions} onChange={(value) => set({ display: value as NoticeDraft["display"] })} />
            </div>
            <div className="field">
              <label htmlFor="notice-audience">谁能看到</label>
              <SelectMenu id="notice-audience" value={draft.audience} options={audienceOptions} onChange={(value) => set({ audience: value as NoticeDraft["audience"] })} />
            </div>
          </div>
          {field("expires", "到期时间（可选）", "到了之后自动不再显示，不填就一直显示。按这台设备的时间填写。", (props) => <input {...props} className="input notice-expires" type="datetime-local" max="9999-12-31T23:59" value={draft.expires} onChange={(event) => set({ expires: event.target.value })} />)}
          <span className="field-hint">改了标题或内容再保存，就是新的一版，关掉过的人会再看到一次。只改开关、级别、展示方式、谁能看到或到期时间，关掉过的人不会再看到。</span>

          <div className="settings-subsection">
            <h3>预览</h3>
            <NoticePreview draft={draft} />
          </div>

          {dirty ? (
            <div className="unsaved-notice" role="status">
              <div>
                <strong>有未保存的修改</strong>
                <span className={error ? "error" : undefined}>{error || "保存后才会生效。"}</span>
              </div>
              <button className="button primary" type="button" onClick={() => void save()} disabled={busy}>{busy ? "请稍候" : "保存公告"}</button>
            </div>
          ) : null}
        </div>
      </section>
    </SettingsAdmin>
  );
}

const ReloadButton = ({ busy, onClick }: { busy: boolean; onClick: () => void }) => (
  <button className="button" type="button" onClick={onClick} disabled={busy}><RefreshCw size={16} aria-hidden="true" />刷新</button>
);

/** 用的就是访客看到的那些组件，内容是还没有保存的 */
function NoticePreview({ draft }: { draft: NoticeDraft }) {
  const [open, setOpen] = useState(false);
  const notice = previewOf(draft);
  if (notice.content === "") {
    return <p className="field-hint">填写内容之后，这里会显示访客看到的样子。</p>;
  }
  if (draft.display === "bar") {
    // 预览里的关闭按钮不起作用
    return <div className="notice-preview"><NoticeBar notice={notice} onClose={() => undefined} /></div>;
  }
  return (
    <>
      <div className="notice-preview dialog">
        <h4>{notice.title || defaultNoticeTitle}</h4>
        <NoticeBody {...notice} />
      </div>
      <button className="button" type="button" onClick={() => setOpen(true)}>弹出来看看</button>
      <NoticeDialog notice={notice} open={open} onClose={() => setOpen(false)} />
    </>
  );
}
