"use client";

import { useId, useState } from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import { useAccount } from "@/components/account-context";
import { apiJson, copyTextToClipboard, isUncertain } from "@/components/client-api";
import { usePasswordConfirm } from "@/components/password-confirm";
import { reportFailure } from "@/components/session";
import { DialogNote } from "@/components/ui/DialogNote";
import { Drawer } from "@/components/ui/Drawer";
import type { RedeemKey } from "@/lib/redeem-types";
import type { ActionRequest } from "./ActionDialog";
import { draftOfKey, emptyKey, keyPatch, keyProblem, readKey } from "./forms";
import type { KeyDraft } from "./forms";
import { keyHint } from "./labels";

const keysPath = "/api/admin/redeem/keys";
const keyPath = (id: string): string => `${keysPath}/${encodeURIComponent(id)}`;

function KeyFields({ draft, busy, ipReliable, set }: { draft: KeyDraft; busy: boolean; ipReliable: boolean; set: (change: Partial<KeyDraft>) => void }) {
  const id = useId();
  const { creditUnit } = useAccount();
  return (
    <>
      <label className="field"><span>名称</span><input className="input" autoComplete="off" maxLength={40} value={draft.name} disabled={busy} placeholder="例如：发卡平台" onChange={(event) => set({ name: event.target.value })} /></label>
      <div className="field-row">
        <label className="field"><span>每日上限（{creditUnit}）</span><input className="input" inputMode="numeric" autoComplete="off" value={draft.dailyCredits} disabled={busy} onChange={(event) => set({ dailyCredits: event.target.value })} /></label>
        <label className="field"><span>单次上限（{creditUnit}）</span><input className="input" inputMode="numeric" autoComplete="off" value={draft.maxCreditsPerCall} disabled={busy} onChange={(event) => set({ maxCreditsPerCall: event.target.value })} /></label>
      </div>
      <p className="field-hint">密钥泄露时，对方每 24 小时最多能发出每日上限那么多{creditUnit}，请按实际销量填写。单次上限是一次调用里每张{creditUnit}乘以张数。</p>
      <div className="field">
        <label htmlFor={id}>来源 IP（可选，每行一个）</label>
        <textarea id={id} className="textarea card-text" rows={3} autoComplete="off" autoCapitalize="off" spellCheck={false} value={draft.allowedIps} disabled={busy} placeholder={"203.0.113.7\n198.51.100.0/24"} onChange={(event) => set({ allowedIps: event.target.value })} />
        <span className="field-hint">填了之后，别的地址拿到密钥也用不了。不填表示不限来源，最多 20 个。</span>
      </div>
      {ipReliable ? null : <p className="action-message warning">来源 IP 限制现在不可靠：服务器没有设置 TRUSTED_PROXY_IP_HEADER，来源地址可以伪造。</p>}
    </>
  );
}

/** 创建密钥。成功后换成只显示一次的完整密钥：点背景、按 Esc 都关不掉，确认保存之后用里面的按钮关 */
export function CreateKeyDialog({ open, ipReliable, onClose, onSaved }: { open: boolean; ipReliable: boolean; onClose: () => void; onSaved: () => void }) {
  const [draft, setDraft] = useState(emptyKey);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  /** 只放在这里：不写进地址、存储或日志，关闭后清掉 */
  const [created, setCreated] = useState<{ key: RedeemKey; secret: string } | null>(null);
  const [kept, setKept] = useState(false);
  /** 可能已经创建了一个：看过列表再来，不能直接再点 */
  const [lost, setLost] = useState(false);
  const { confirm, dialog } = usePasswordConfirm();
  const wrong = keyProblem(draft);
  const fields = readKey(draft);

  function close(): void {
    setCreated(null);
    setKept(false);
    setDraft(emptyKey);
    setProblem("");
    setLost(false);
    onClose();
  }

  async function submit(): Promise<void> {
    setBusy(true);
    setProblem("");
    try {
      const done = await confirm({ title: "创建接口密钥", action: "创建", description: `“${fields?.name}”，每 24 小时最多发 ${fields?.dailyCredits}。拿到密钥的人就能生成卡密。` }, (currentPassword) =>
        apiJson<{ key: RedeemKey; secret: string }>(keysPath, { method: "POST", body: JSON.stringify({ ...fields, currentPassword }) }),
      );
      if (done) {
        setCreated(done.value);
        onSaved();
      }
    } catch (caught) {
      setProblem(reportFailure(caught, "没有创建成功", "没有收到结果，密钥可能已经创建，但完整的密钥只在那次答复里，已经拿不到了。请关闭这个窗口看列表，有这个名字的就删掉它，再重新创建。"));
      if (isUncertain(caught)) {
        setLost(true);
        onSaved();
      }
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Drawer center open={open} locked={busy || created !== null} title={created ? "保存这个密钥" : "新建接口密钥"} onClose={close}>
        {created ? (
          <div className="form-stack">
            <p className="action-message error"><strong>这是唯一一次显示完整的密钥，关闭后不能再查看。</strong>丢了只能删除重建。</p>
            <SecretText secret={created.secret} />
            <p className="field-hint">立即存到调用方的配置里。不要写进网页、公开的代码仓库或聊天记录。</p>
            <label className="check-row"><input type="checkbox" checked={kept} onChange={(event) => setKept(event.target.checked)} /><span>我已经保存好了</span></label>
            <div className="dialog-actions"><button className="button primary" type="button" disabled={!kept} onClick={close}>关闭</button></div>
          </div>
        ) : (
          <form
            className="form-stack"
            autoComplete="off"
            onSubmit={(event) => {
              event.preventDefault();
              if (fields) void submit();
            }}
          >
            <KeyFields draft={draft} busy={busy} ipReliable={ipReliable} set={(change) => { setDraft({ ...draft, ...change }); setProblem(""); }} />
            {wrong ? <p className="action-message error" role="alert">{wrong}</p> : null}
            {problem ? <DialogNote tone="error" note={problem} /> : null}
            <div className="dialog-actions">
              <button className="button" type="button" onClick={close} disabled={busy}>取消</button>
              <button className="button primary" type="submit" disabled={busy || lost || !fields}>{busy ? "请稍候" : "创建"}</button>
            </div>
          </form>
        )}
      </Drawer>
      {dialog}
    </>
  );
}

function SecretText({ secret }: { secret: string }) {
  const [state, setState] = useState("");
  return (
    <>
      <code className="secret-text">{secret}</code>
      <div className="button-row"><button className="button" type="button" onClick={() => copyTextToClipboard(secret).then(() => setState("已复制"), () => setState("浏览器不允许自动复制，请选中上面的密钥复制"))}>复制密钥</button><span className="field-hint" role="status">{state}</span></div>
    </>
  );
}

export function EditKeyDialog({ target, ipReliable, onClose, onSaved }: { target: RedeemKey | null; ipReliable: boolean; onClose: () => void; onSaved: (text: string) => void }) {
  const [busy, setBusy] = useState(false);
  const { confirm, dialog } = usePasswordConfirm();
  return (
    <>
      <Drawer center open={target !== null} locked={busy} title={`修改“${target?.name ?? ""}”`} onClose={onClose}>
        {target ? <EditKeyForm key={target.id} target={target} busy={busy} setBusy={setBusy} ipReliable={ipReliable} confirm={confirm} onClose={onClose} onSaved={onSaved} /> : null}
      </Drawer>
      {dialog}
    </>
  );
}

function EditKeyForm({ target, busy, setBusy, ipReliable, confirm, onClose, onSaved }: {
  target: RedeemKey;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  ipReliable: boolean;
  confirm: ReturnType<typeof usePasswordConfirm>["confirm"];
  onClose: () => void;
  onSaved: (text: string) => void;
}) {
  const [draft, setDraft] = useState(() => draftOfKey(target));
  const [problem, setProblem] = useState("");
  const wrong = keyProblem(draft);
  const fields = readKey(draft);
  const patch = fields ? keyPatch(target, fields) : {};

  async function submit(): Promise<void> {
    setBusy(true);
    setProblem("");
    try {
      const done = await confirm({ title: `修改“${target.name}”`, action: "确认修改", description: "调高上限或放宽来源之后，拿到这个密钥的人能做的事更多。" }, (currentPassword) =>
        apiJson(keyPath(target.id), { method: "PATCH", body: JSON.stringify({ ...patch, currentPassword }) }),
      );
      if (done) {
        onSaved(`“${fields?.name}”已保存。`);
      }
    } catch (caught) {
      setProblem(reportFailure(caught, "没有保存成功", "没有收到结果，可能已经保存。请关闭这个窗口，刷新后看现在的内容。"));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form
      className="form-stack"
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <KeyFields draft={draft} busy={busy} ipReliable={ipReliable} set={(change) => { setDraft({ ...draft, ...change }); setProblem(""); }} />
      {wrong ? <p className="action-message error" role="alert">{wrong}</p> : null}
      {problem ? <DialogNote tone="error" note={problem} /> : null}
      <div className="dialog-actions">
        <button className="button" type="button" onClick={onClose} disabled={busy}>取消</button>
        <button className="button primary" type="submit" disabled={busy || !fields || Object.keys(patch).length === 0}>{busy ? "请稍候" : "保存"}</button>
      </div>
    </form>
  );
}

/** 怀疑泄露：按顺序一步步处理。每一步都可以单独做，做过的打勾 */
export function LeakDialog({ target, onDisable, onAct, onCreate, onClose }: {
  target: RedeemKey | null;
  /** 停用密钥，不需要密码；失败时抛出错误 */
  onDisable: (key: RedeemKey) => Promise<void>;
  onAct: (request: ActionRequest) => void;
  onCreate: () => void;
  onClose: () => void;
}) {
  return (
    <Drawer center open={target !== null} title="怀疑密钥泄露" onClose={onClose}>
      {target ? <LeakSteps key={target.id} target={target} onDisable={onDisable} onAct={onAct} onCreate={onCreate} /> : null}
    </Drawer>
  );
}

function LeakSteps({ target, onDisable, onAct, onCreate }: { target: RedeemKey; onDisable: (key: RedeemKey) => Promise<void>; onAct: (request: ActionRequest) => void; onCreate: () => void }) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  const [stopped, setStopped] = useState(!target.enabled);
  const step = (title: string, text: string, control: ReactNode): ReactNode => (
    <li>
      <strong>{title}</strong>
      <span>{text}</span>
      {control}
    </li>
  );
  return (
    <div className="form-stack">
      <p className="dialog-text">“{target.name}”（{keyHint(target.id)}），一共生成过 {target.issuedTotal.codes} 张。请按顺序处理：</p>
      {problem ? <DialogNote tone="error" note={problem} /> : null}
      <ol className="leak-steps">
        {step(
          "停用密钥",
          "下一次调用就失效，不需要密码。",
          <button
            className="button primary"
            type="button"
            disabled={busy || stopped}
            onClick={() => {
              setBusy(true);
              setProblem("");
              onDisable(target).then(() => setStopped(true), (caught: unknown) => setProblem(reportFailure(caught, "没有停用成功", "没有收到结果，可能已经停用。请再点一次，重复停用没有影响。"))).finally(() => setBusy(false));
            }}
          >
            {stopped ? "已经停用" : busy ? "正在停用…" : "停用密钥"}
          </button>,
        )}
        {step(
          "停用它生成的、还没兑换的全部卡密",
          "买家暂时不能兑换，但不会丢。可以填开始时间，要选到泄露之前 24 小时。",
          <button className="button" type="button" onClick={() => onAct({ action: "disable", target: { kind: "key", keyId: target.id, label: `“${target.name}”生成的全部卡密` } })}>停用它生成的卡密</button>,
        )}
        {step(
          "到批次里核对",
          "与自己的订单对得上的，逐批启用；对不上的，按批次再停用一次或作废，这样以后误点了启用也不会恢复。",
          <Link className="button" href={`/admin/redeem/batches?keyId=${encodeURIComponent(target.id)}`}>查看它的批次</Link>,
        )}
        {step("新建一个密钥给脚本用", "不要用新密钥重试旧订单的去重标识（requestId），会再生成一批。", <button className="button" type="button" onClick={onCreate}>新建密钥</button>)}
      </ol>
    </div>
  );
}
