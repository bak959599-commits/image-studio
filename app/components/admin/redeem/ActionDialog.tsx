"use client";

import { useEffect, useId, useState } from "react";
import Link from "next/link";
import { apiJson, isUncertain } from "@/components/client-api";
import { reportFailure } from "@/components/session";
import { DialogNote } from "@/components/ui/DialogNote";
import { CloseByButtonOnly, Drawer } from "@/components/ui/Drawer";
import { actionBody, actionLabels, actionMeanings, actionResult, isPermanent, logActions, lostActionText, totalText } from "./actions";
import type { CodeAction, CodeTarget } from "./actions";

export interface ActionRequest {
  target: CodeTarget;
  /** 从哪个按钮打开；不给时让管理员选 */
  action?: CodeAction;
}

/** 停用、启用、作废、删除。张数多时要等几秒，期间不能关闭，也不会自动重试 */
export function ActionDialog({ request, onClose, onDone }: { request: ActionRequest | null; onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <Drawer center open={request !== null} locked={busy} title={request?.action ? `${actionLabels[request.action]}卡密` : "处理卡密"} onClose={onClose}>
      {request ? <ActionForm request={request} busy={busy} setBusy={setBusy} onClose={onClose} onDone={onDone} /> : null}
    </Drawer>
  );
}

/** 整个批次或密钥现在一共有多少张。打开时现查：页面上的数字可能是筛选之后的，或已经过时 */
function useTotal(target: CodeTarget): number | null | undefined {
  const [total, setTotal] = useState<number | null | undefined>(target.kind === "ids" ? target.ids.length : null);
  const query = target.kind === "ids" ? "" : target.kind === "batch" ? `batchId=${encodeURIComponent(target.batchId)}` : `keyId=${encodeURIComponent(target.keyId)}`;
  useEffect(() => {
    if (query) {
      apiJson<{ total: number }>(`/api/admin/redeem/codes?${query}&page=1&pageSize=1`).then((found) => setTotal(found.total), () => setTotal(undefined)); // 只是说明，查不到也能操作
    }
  }, [query]);
  return total;
}

function ActionForm({ request: { action: preset, target }, busy, setBusy, onClose, onDone }: {
  request: ActionRequest;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onClose: () => void;
  onDone: () => void;
}) {
  const id = useId();
  const [action, setAction] = useState<CodeAction | null>(preset ?? null);
  const [reason, setReason] = useState("");
  const [since, setSince] = useState("");
  const [answer, setAnswer] = useState("");
  const total = useTotal(target);
  const [problem, setProblem] = useState<{ text: string; lost: boolean } | null>(null);

  async function submit(): Promise<void> {
    if (!action) {
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      const body = actionBody(action, target, { reason, since: since ? new Date(since).toISOString() : null });
      setAnswer(actionResult(action, target.kind, await apiJson("/api/admin/redeem/codes/actions", { method: "POST", body: JSON.stringify(body) })));
      onDone();
    } catch (caught) {
      const lost = isUncertain(caught);
      setProblem({ lost, text: lost ? lostActionText(action, target) : reportFailure(caught, "没有处理成功") });
      onDone();
    } finally {
      setBusy(false);
    }
  }

  if (answer) {
    return (
      <>
        <CloseByButtonOnly />
        <p className="action-message success" role="status">{answer}</p>
        <div className="dialog-actions"><button className="button primary" type="button" onClick={onClose}>知道了</button></div>
      </>
    );
  }
  return (
    <form
      className="form-stack"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <p className="dialog-text"><strong>{target.label}</strong>，{totalText(total)}</p>
      <div className="choice-list" role="radiogroup" aria-label="要做什么">
        {(["disable", "void", "enable", "delete"] as const).filter((value) => !preset || value === preset || (preset === "disable" && value === "void") || (preset === "void" && value === "disable")).map((value) => (
          <label className="choice" key={value}>
            <input type="radio" name={id} checked={action === value} disabled={busy} onChange={() => setAction(value)} />
            <strong>{actionLabels[value]}</strong>
            <small>{actionMeanings[value]}</small>
          </label>
        ))}
      </div>
      {target.kind === "key" ? (
        <div className="field">
          <label htmlFor={`${id}-since`}>只处理这个时间之后生成的（可选）</label>
          <input id={`${id}-since`} className="input" type="datetime-local" value={since} disabled={busy} onChange={(event) => setSince(event.target.value)} />
          <p className="field-hint">处理期间新生成的不包括在内。密钥泄露时，请先停用密钥，再处理卡密。</p>
        </div>
      ) : null}
      {action === "disable" ? <p className="action-message warning">停用之后，已经卖出去的也不能兑换。</p> : null}
      {action === "void" ? <p className="action-message error"><strong>作废之后不能恢复。</strong>已经卖出去的也永远不能兑换，这个码也不能再添加。</p> : null}
      {action === "delete" ? <p className="action-message error"><strong>删除之后不能恢复。</strong>已经卖出去、还没有兑换的，买家也不能再兑换。</p> : null}
      <div className="field">
        <label htmlFor={`${id}-reason`}>原因（可选，写进操作记录）</label>
        <input id={`${id}-reason`} className="input" autoComplete="off" maxLength={200} value={reason} disabled={busy} placeholder={action === "void" ? "例如：买家退款" : undefined} onChange={(event) => setReason(event.target.value)} />
      </div>
      {busy ? <DialogNote tone="info" note="正在处理，张数多时要等几秒，请不要关闭或重复提交…" /> : null}
      {problem ? (
        <DialogNote tone="error" note={problem.text}>
          {problem.text}
          {problem.lost ? <CloseByButtonOnly /> : null}
          {problem.lost && action ? <p><Link href={`/admin/redeem/logs?action=${logActions[action]}`}>打开操作记录</Link></p> : null}
        </DialogNote>
      ) : null}
      <div className="dialog-actions">
        <button className="button" type="button" onClick={onClose} disabled={busy}>取消</button>
        <button className={action && isPermanent(action) ? "button danger" : "button primary"} type="submit" disabled={busy || !action}>
          {busy ? "正在处理…" : action ? `${isPermanent(action) ? "确定" : ""}${actionLabels[action]}${isPermanent(action) ? "，不能恢复" : ""}` : "请先选择"}
        </button>
      </div>
    </form>
  );
}
