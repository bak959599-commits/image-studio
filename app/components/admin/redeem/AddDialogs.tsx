"use client";

import { useState } from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import { useAccount } from "@/components/account-context";
import { ApiError, apiJson, isUncertain } from "@/components/client-api";
import { reportFailure } from "@/components/session";
import { DialogNote } from "@/components/ui/DialogNote";
import { CloseByButtonOnly, Drawer } from "@/components/ui/Drawer";
import { formatYuan } from "@/lib/pricing";
import type { AdminRedeemSettings, RedeemBatch } from "@/lib/redeem-types";
import type { ExportRequest } from "./ExportDialog";
import { ExpiryField } from "./ExpiryField";
import { batchTotal, expiryTime, generateProblem, wholeNumber } from "./forms";
import { confirmLabels } from "./labels";
import { canConfirm, canResubmit, confirmOf, hiddenLines, kindsToConfirm, lineText, readProblems, startReview, toggleKind } from "./manual-flow";
import type { ManualReview } from "./manual-flow";

type Limits = Pick<AdminRedeemSettings, "maxQuantity" | "maxCreditsPerCode">;

interface DialogProps {
  open: boolean;
  limits: Limits;
  onClose: () => void;
  /** 保存了一批：列表要重新读取 */
  onSaved: () => void;
  onExport: (request: ExportRequest) => void;
}

const codesPath = "/api/admin/redeem/codes";
/** 没有收到结果：可能已经保存了一批，重试会再来一批 */
const lostText = "没有收到结果，可能已经保存了一批。请先到批次列表里看有没有，不要直接再试一次。";

function LostNote() {
  return <DialogNote tone="error" note={lostText}><CloseByButtonOnly />{lostText}<p><Link href="/admin/redeem/batches">打开批次列表</Link></p></DialogNote>;
}

/** 几项设置两种添加方式都有 */
function CommonFields({ busy, maxUses, note, expiry, expiryCustom, unit, set, children }: {
  busy: boolean;
  maxUses: string;
  note: string;
  expiry: string;
  expiryCustom: string;
  unit: string;
  set: (change: { maxUses?: string; note?: string; expiry?: string; expiryCustom?: string }) => void;
  children?: ReactNode;
}) {
  return (
    <>
      <div className="field-row">
        <ExpiryField choice={expiry} custom={expiryCustom} disabled={busy} onChange={(choice, custom) => set({ expiry: choice, expiryCustom: custom })} />
        <label className="field"><span>每张可以兑换几次</span><input className="input" inputMode="numeric" autoComplete="off" value={maxUses} disabled={busy} onChange={(event) => set({ maxUses: event.target.value })} /></label>
        {children}
      </div>
      {(wholeNumber(maxUses) ?? 1) > 1 ? <p className="action-message info">可以兑换多次的用于活动，每个账号只能用一次。同一个人注册几个账号就能用几次，开放注册时每张的{unit}不要给太多。</p> : null}
      <label className="field"><span>备注（可选，用户看不到）</span><input className="input" autoComplete="off" maxLength={200} value={note} disabled={busy} placeholder="例如：双十二" onChange={(event) => set({ note: event.target.value })} /></label>
    </>
  );
}

const emptyGenerate = { credits: "", quantity: "", maxUses: "1", prefix: "", note: "", expiry: "", expiryCustom: "" };

export function GenerateDialog(props: DialogProps) {
  const [busy, setBusy] = useState(false);
  return (
    <Drawer center open={props.open} locked={busy} title="生成卡密" onClose={props.onClose}>
      <GenerateForm {...props} busy={busy} setBusy={setBusy} />
    </Drawer>
  );
}

function GenerateForm({ limits, busy, setBusy, onClose, onSaved, onExport }: DialogProps & { busy: boolean; setBusy: (busy: boolean) => void }) {
  const { creditShowYuan, creditUnit } = useAccount();
  const [draft, setDraft] = useState(emptyGenerate);
  const [problem, setProblem] = useState("");
  const [lost, setLost] = useState(false);
  const [batch, setBatch] = useState<RedeemBatch | null>(null);
  const set = (change: Partial<typeof emptyGenerate>): void => {
    setDraft({ ...draft, ...change });
    setProblem("");
  };
  const wrong = generateProblem(draft, limits, creditUnit);
  const total = batchTotal(draft);
  const expiresAt = expiryTime(draft.expiry, draft.expiryCustom);
  const ready = total !== null && !wrong && expiresAt !== undefined && !lost;

  async function submit(): Promise<void> {
    setBusy(true);
    setProblem("");
    try {
      const { batch: saved } = await apiJson<{ batch: RedeemBatch }>(codesPath, {
        method: "POST",
        body: JSON.stringify({ credits: wholeNumber(draft.credits), quantity: wholeNumber(draft.quantity), maxUses: wholeNumber(draft.maxUses), expiresAt, note: draft.note, prefix: draft.prefix.trim() }),
      });
      setBatch(saved);
      onSaved();
    } catch (caught) {
      if (isUncertain(caught)) {
        setLost(true);
        onSaved();
      } else {
        setProblem(reportFailure(caught, "没有生成成功"));
      }
    } finally {
      setBusy(false);
    }
  }

  if (batch) {
    const label = `刚生成的 ${batch.quantity} 张卡密`;
    const take = (start: "copy" | "download"): void => {
      onClose();
      onExport({ source: { kind: "batch", batchId: batch.id, label }, start });
    };
    return (
      <div className="form-stack">
        <CloseByButtonOnly />
        <p className="action-message success" role="status">已生成 {batch.quantity} 张，合计 {batch.totalCredits} {creditUnit}。</p>
        <p className="dialog-text">复制或下载之后，这些卡密会记为“已交出”。稍后也可以在“批次”里导出，不要因为没有存下来就重新生成。</p>
        <div className="dialog-actions">
          <button className="button" type="button" onClick={onClose}>稍后再说</button>
          <button className="button" type="button" onClick={() => take("download")}>下载文本</button>
          <button className="button primary" type="button" onClick={() => take("copy")}>复制全部</button>
        </div>
      </div>
    );
  }
  return (
    <form
      className="form-stack"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) void submit();
      }}
    >
      <div className="field-row">
        <label className="field"><span>每张的{creditUnit}</span><input className="input" inputMode="numeric" autoComplete="off" value={draft.credits} disabled={busy} placeholder={`最多 ${limits.maxCreditsPerCode}`} onChange={(event) => set({ credits: event.target.value })} /></label>
        <label className="field"><span>数量</span><input className="input" inputMode="numeric" autoComplete="off" value={draft.quantity} disabled={busy} placeholder={`一次最多 ${limits.maxQuantity} 张`} onChange={(event) => set({ quantity: event.target.value })} /></label>
      </div>
      <CommonFields busy={busy} unit={creditUnit} {...draft} set={set}>
        <label className="field"><span>前缀（可选）</span><input className="input" autoComplete="off" autoCapitalize="characters" maxLength={10} value={draft.prefix} disabled={busy} placeholder="例如 VIP" onChange={(event) => set({ prefix: event.target.value })} /></label>
      </CommonFields>
      {total !== null && !wrong ? <p className="dialog-text">这一批全部兑换完是 <strong>{total} {creditUnit}</strong>{creditShowYuan ? `（≈${formatYuan(total)}）` : ""}。</p> : null}
      {wrong ? <p className="action-message error" role="alert">{wrong}</p> : null}
      {problem ? <DialogNote tone="error" note={problem} /> : null}
      {lost ? <LostNote /> : null}
      <div className="dialog-actions">
        <button className="button" type="button" onClick={onClose} disabled={busy}>取消</button>
        <button className="button primary" type="submit" disabled={busy || !ready}>{busy ? "正在生成…" : "生成"}</button>
      </div>
    </form>
  );
}

const emptyManual = { text: "", credits: "", maxUses: "1", note: "", expiry: "", expiryCustom: "" };

export function ManualDialog(props: DialogProps) {
  const [busy, setBusy] = useState(false);
  return (
    <Drawer wide open={props.open} locked={busy} title="手动添加卡密" onClose={props.onClose}>
      <ManualForm {...props} busy={busy} setBusy={setBusy} />
    </Drawer>
  );
}

function ManualForm({ limits, busy, setBusy, onClose, onSaved }: DialogProps & { busy: boolean; setBusy: (busy: boolean) => void }) {
  const { creditUnit } = useAccount();
  const [draft, setDraft] = useState(emptyManual);
  const [review, setReview] = useState<ManualReview | null>(null);
  const [problem, setProblem] = useState("");
  const [lost, setLost] = useState(false);
  const [batch, setBatch] = useState<RedeemBatch | null>(null);
  /** 改了内容，之前逐行检查的结果和已经勾的确认都不再适用 */
  const set = (change: Partial<typeof emptyManual>): void => {
    setDraft({ ...draft, ...change });
    setReview(null);
    setProblem("");
  };
  const credits = wholeNumber(draft.credits);
  const wrong = draft.credits.trim() !== "" && credits === null ? `默认${creditUnit}需要是大于 0 的整数` : (credits ?? 0) > limits.maxCreditsPerCode ? `每张最多 ${limits.maxCreditsPerCode} ${creditUnit}` : wholeNumber(draft.maxUses) === null ? "可兑换次数需要是大于 0 的整数" : "";
  const expiresAt = expiryTime(draft.expiry, draft.expiryCustom);
  const ready = draft.text.trim() !== "" && !wrong && expiresAt !== undefined && !lost && (review === null || canResubmit(review));

  async function submit(): Promise<void> {
    setBusy(true);
    setProblem("");
    try {
      const { batch: saved } = await apiJson<{ batch: RedeemBatch }>(`${codesPath}/manual`, {
        method: "POST",
        body: JSON.stringify({ text: draft.text, ...(credits ? { credits } : {}), maxUses: wholeNumber(draft.maxUses), expiresAt, note: draft.note, confirm: confirmOf(review) }),
      });
      setBatch(saved);
      onSaved();
    } catch (caught) {
      const found = caught instanceof ApiError ? readProblems(caught.code, caught.body) : null;
      if (found) {
        setReview(startReview(found, review));
      } else if (isUncertain(caught)) {
        setLost(true);
        onSaved();
      } else {
        setProblem(reportFailure(caught, "没有添加成功"));
      }
    } finally {
      setBusy(false);
    }
  }

  if (batch) {
    return (
      <div className="form-stack">
        <CloseByButtonOnly />
        <p className="action-message success" role="status">已添加 {batch.quantity} 张，合计 {batch.totalCredits} {creditUnit}。</p>
        <p className="dialog-text">手动添加的都算“已交出”，默认不会再导出。</p>
        <div className="dialog-actions"><button className="button primary" type="button" onClick={onClose}>知道了</button></div>
      </div>
    );
  }
  return (
    <form
      className="form-stack"
      onSubmit={(event) => {
        event.preventDefault();
        if (ready) void submit();
      }}
    >
      <div className="field">
        <label htmlFor="manualCodes">卡密，每行一张：卡密,{creditUnit}</label>
        <textarea
          id="manualCodes"
          className="textarea card-text"
          rows={8}
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          value={draft.text}
          disabled={busy}
          placeholder={"ABCD-1234-EFGH-5678,1000\nWXYZ-8765-MNPQ-4321,500"}
          onChange={(event) => set({ text: event.target.value })}
        />
        <span className="field-hint">用逗号、分号、竖线、制表符或“----”隔开都可以，空格不算分隔。没有写{creditUnit}的行用下面的默认值。一次最多 {limits.maxQuantity} 行。</span>
      </div>
      <div className="field-row">
        <label className="field"><span>默认{creditUnit}（可选）</span><input className="input" inputMode="numeric" autoComplete="off" value={draft.credits} disabled={busy} placeholder={`最多 ${limits.maxCreditsPerCode}`} onChange={(event) => set({ credits: event.target.value })} /></label>
      </div>
      <CommonFields busy={busy} unit={creditUnit} {...draft} set={set} />
      {wrong ? <p className="action-message error" role="alert">{wrong}</p> : null}
      {review ? <LineReview review={review} text={draft.text} busy={busy} onChange={setReview} /> : null}
      {problem ? <DialogNote tone="error" note={problem} /> : null}
      {lost ? <LostNote /> : null}
      <div className="dialog-actions">
        <button className="button" type="button" onClick={onClose} disabled={busy}>取消</button>
        <button className="button primary" type="submit" disabled={busy || !ready}>{busy ? "正在检查…" : review && !review.mustFix ? "确认并添加" : "添加"}</button>
      </div>
    </form>
  );
}

/** 有问题的行。必须改的在最前面；需要留意的按种类逐个勾选，一开始都没有勾 */
function LineReview({ review, text, busy, onChange }: { review: ManualReview; text: string; busy: boolean; onChange: (review: ManualReview) => void }) {
  const labels = confirmLabels(useAccount().creditUnit);
  const total = Object.values(review.counts).reduce((sum, count) => sum + (count ?? 0), 0);
  return (
    <section className="line-review">
      <DialogNote toTop tone={review.mustFix ? "error" : "info"} note={review.error} />
      <ul className="line-problems">
        {review.problems.map(({ kind, line, message }, index) => (
          <li key={`${line}-${kind}-${index}`} className={canConfirm({ kind }) ? undefined : "must-fix"}>
            <span>第 {line} 行</span>
            <code>{lineText(text, line)}</code>
            <span>{message}</span>
          </li>
        ))}
      </ul>
      {total > review.problems.length ? <p className="field-hint">一共有 {total} 处，这里只列出 {review.problems.length} 处{review.mustFix ? "，必须改的优先列出" : ""}。</p> : null}
      {review.mustFix ? <p className="field-hint">请改好上面标出来的行，再点“添加”。</p> : null}
      {kindsToConfirm(review).map((kind) => {
        const hidden = hiddenLines(review, kind);
        return (
          <div key={kind}>
            <label className="check-row">
              <input type="checkbox" checked={review.ticked.includes(kind)} disabled={busy} onChange={() => onChange(toggleKind(review, kind))} />
              <span>{labels[kind].name}的 {review.counts[kind]} 行：{labels[kind].accept}</span>
            </label>
            {hidden > 0 ? <p className="action-message warning">其中另有 {hidden} 行没有列在上面，勾选之后它们也会一起添加。想逐行看清楚的话，请减少行数，分几批添加。</p> : null}
          </div>
        );
      })}
    </section>
  );
}
