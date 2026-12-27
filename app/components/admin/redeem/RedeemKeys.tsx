"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import clsx from "clsx";
import { useAccount } from "@/components/account-context";
import { SecurityPanel } from "@/components/admin/SecurityPanel";
import { ListLoading, Pager } from "@/components/admin/TabbedAdmin";
import { useAdminList } from "@/components/admin/use-admin-list";
import { useUrlFilters } from "@/components/admin/use-url-filters";
import { apiJson } from "@/components/client-api";
import { usePasswordConfirm } from "@/components/password-confirm";
import { DetailList, fullTime, shortTime } from "@/components/recharge/recharge-shared";
import { reportFailure } from "@/components/session";
import { FitTable } from "@/components/ui/FitTable";
import type { RedeemCall, RedeemKey } from "@/lib/redeem-types";
import { ActionDialog } from "./ActionDialog";
import type { ActionRequest } from "./ActionDialog";
import { keyUsage } from "./forms";
import { CreateKeyDialog, EditKeyDialog, LeakDialog } from "./KeyDialogs";
import { callLabels, callResult, keyHint } from "./labels";
import { ReloadButton, RedeemAdmin } from "./RedeemAdmin";

interface KeysResponse {
  keys: RedeemKey[];
  ipReliable: boolean;
}

const loadKeys = (): Promise<KeysResponse> => apiJson<KeysResponse>("/api/admin/redeem/keys");

export function RedeemKeys() {
  const { data, error: loadError, loading, reload } = useAdminList(loadKeys, "接口密钥没有加载出来");
  const { confirm, dialog } = usePasswordConfirm();
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [editing, setEditing] = useState<RedeemKey | null>(null);
  const [leaked, setLeaked] = useState<RedeemKey | null>(null);
  const [acting, setActing] = useState<ActionRequest | null>(null);
  const [version, setVersion] = useState(0);
  const keys = data?.keys ?? [];
  const ipReliable = data?.ipReliable ?? true;

  const changed = (text = ""): void => {
    setMessage(text);
    setError("");
    setVersion((value) => value + 1);
    void reload();
  };
  const patch = (key: RedeemKey, enabled: boolean, currentPassword?: string): Promise<unknown> =>
    apiJson(`/api/admin/redeem/keys/${encodeURIComponent(key.id)}`, { method: "PATCH", body: JSON.stringify({ enabled, currentPassword }) });

  async function run(failure: string, action: () => Promise<string>): Promise<void> {
    setBusy(true);
    setMessage("");
    setError("");
    try {
      changed(await action());
    } catch (caught) {
      setError(reportFailure(caught, failure, "没有收到结果，可能已经做了。请看下面重新读取的列表。"));
      void reload();
    } finally {
      setBusy(false);
    }
  }
  const toggle = (key: RedeemKey): Promise<void> =>
    run(key.enabled ? "没有停用成功" : "没有启用成功", async () => {
      const done = await confirm({ title: `启用“${key.name}”`, action: "确认启用", description: "启用之后，拿到这个密钥的人又能生成卡密。" }, (currentPassword) => patch(key, !key.enabled, currentPassword));
      return done ? `“${key.name}”已${key.enabled ? "停用，下一次调用就失效" : "启用"}。` : "没有启用。";
    });
  const remove = async (key: RedeemKey): Promise<void> => {
    if (window.confirm(`确定删除密钥“${key.name}”吗？删除后立即失效，不能恢复。已经发出去的卡密不受影响。`)) {
      await run("没有删除成功", async () => {
        await apiJson(`/api/admin/redeem/keys/${encodeURIComponent(key.id)}`, { method: "DELETE" });
        return `“${key.name}”已删除。`;
      });
    }
  };

  return (
    <RedeemAdmin
      active="keys"
      actions={
        <>
          <ReloadButton busy={loading} onClick={() => changed()} />
          <button className="button primary" type="button" onClick={() => setCreating(true)}>新建密钥</button>
        </>
      }
    >
      {loadError || error ? <p className="action-message error" role="alert">{error || loadError}</p> : null}
      {message ? <p className="action-message success" role="status">{message}</p> : null}
      <SecurityPanel version={version} onKeysPage />
      {ipReliable ? null : <p className="action-message warning">来源 IP 限制现在不可靠：服务器没有设置 TRUSTED_PROXY_IP_HEADER，来源地址可以伪造。</p>}

      <section className="panel admin-ops-panel">
        {keys.map((key) => (
          <KeyCard key={key.id} item={key} busy={busy} onEdit={() => setEditing(key)} onToggle={() => void toggle(key)} onRemove={() => void remove(key)} onLeak={() => setLeaked(key)} />
        ))}
        {!data && !error ? <ListLoading /> : null}
        {data && keys.length === 0 ? <div className="empty-state"><span>还没有接口密钥。只在发卡网卖固定库存的话不需要它：在“卡密”里批量生成，复制后贴进发卡网。</span></div> : null}
      </section>
      <Calls keys={keys} version={version} />

      <CreateKeyDialog open={creating} ipReliable={ipReliable} onClose={() => setCreating(false)} onSaved={() => changed()} />
      <EditKeyDialog target={editing} ipReliable={ipReliable} onClose={() => setEditing(null)} onSaved={(text) => { setEditing(null); changed(text); }} />
      <LeakDialog
        target={leaked}
        onDisable={async (key) => {
          await patch(key, false);
          changed();
        }}
        onAct={setActing}
        onCreate={() => {
          setLeaked(null);
          setCreating(true);
        }}
        onClose={() => setLeaked(null)}
      />
      <ActionDialog request={acting} onClose={() => setActing(null)} onDone={() => changed()} />
      {dialog}
    </RedeemAdmin>
  );
}

function KeyCard({ item, busy, onEdit, onToggle, onRemove, onLeak }: { item: RedeemKey; busy: boolean; onEdit: () => void; onToggle: () => void; onRemove: () => void; onLeak: () => void }) {
  const { creditUnit } = useAccount();
  const { set } = useUrlFilters();
  const { manyRefused, nearLimit } = keyUsage(item);
  return (
    <article className="event-card">
      <div className="event-head">
        <h3>{item.name}</h3>
        <span className="badge-row">
          <span className={clsx("badge", item.enabled && item.creatorActive ? "success" : "neutral")}>{!item.creatorActive ? "不能使用" : item.enabled ? "可用" : "已停用"}</span>
          {nearLimit ? <span className="badge warning">接近每日上限</span> : null}
          {manyRefused ? <span className="badge danger">被拒绝较多</span> : null}
        </span>
      </div>
      {item.creatorActive ? null : <p className="action-message warning">创建它的管理员（{item.createdByEmail}）已被降级、禁用或删除，这个密钥不能用，也不能启用。请新建一个。</p>}
      <DetailList
        items={[
          ["密钥", <code key="id">{keyHint(item.id)}</code>],
          ["近 24 小时已发", <span key="used" data-tone={nearLimit ? "warning" : undefined}>{item.issuedLast24h.credits} / {item.dailyCredits} {creditUnit}（{item.issuedLast24h.codes} 张）</span>],
          ["单次上限", `${item.maxCreditsPerCall} ${creditUnit}`],
          ["近 24 小时调用", <span key="calls" data-tone={manyRefused ? "danger" : undefined}>{item.callsLast24h.total} 次，被拒绝 {item.callsLast24h.refused} 次</span>],
          ["一共发出", `${item.issuedTotal.codes} 张，${item.issuedTotal.credits} ${creditUnit}`],
          ["来源 IP", item.allowedIps.length > 0 ? item.allowedIps.join("、") : "不限"],
          ["最近使用", item.lastUsedAt ? `${fullTime(item.lastUsedAt)}${item.lastUsedIp ? `，${item.lastUsedIp}` : ""}` : "还没有用过"],
          ["创建", `${item.createdBy}（${item.createdByEmail}），${fullTime(item.createdAt)}`],
        ]}
      />
      <div className="button-row">
        <button className="button" type="button" onClick={onEdit} disabled={busy}>修改</button>
        {item.creatorActive ? <button className="button" type="button" data-swaps="" onClick={onToggle} disabled={busy}>{item.enabled ? "停用" : "启用"}</button> : null}
        <Link className="button" href={`/admin/redeem/batches?keyId=${encodeURIComponent(item.id)}`}>它生成的批次</Link>
        <Link className="button" href={`/admin/redeem?keyId=${encodeURIComponent(item.id)}`}>它生成的卡密</Link>
        <button className="button" type="button" onClick={() => { set({ keyId: item.id }); document.getElementById("redeem-calls")?.scrollIntoView({ behavior: "smooth" }); }}>调用记录</button>
        <button className="button" type="button" onClick={onLeak} disabled={busy}>怀疑泄露…</button>
        <button className="button danger" type="button" onClick={onRemove} disabled={busy}>删除</button>
      </div>
    </article>
  );
}

const pageSize = 20;

/** 谁在什么时候用密钥调用过。地址里的 keyId、refused、page 都是这里的筛选 */
function Calls({ keys, version }: { keys: RedeemKey[]; version: number }) {
  const { creditUnit } = useAccount();
  const { get, openPage, page, search, set } = useUrlFilters();
  const load = useCallback(() => {
    void version; // 上面刷新时一起重新读取
    const query = new URLSearchParams(search);
    query.set("pageSize", String(pageSize));
    return apiJson<{ calls: RedeemCall[]; total: number }>(`/api/admin/redeem/calls?${query}`);
  }, [search, version]);
  const { data, error } = useAdminList(load, "调用记录没有加载出来");
  const calls = data?.calls ?? [];
  const keyId = get("keyId");
  return (
    <section className="panel admin-ops-panel" id="redeem-calls">
      <div className="panel-header"><div><h2>调用记录</h2><p>生成和作废保留 90 天，其他的 7 天。</p></div></div>
      <div className="admin-filter-bar order-filter">
        <select aria-label="哪个密钥" value={keyId} onChange={(event) => set({ keyId: event.target.value })}>
          <option value="">全部密钥</option>
          {keys.map(({ id, name }) => <option key={id} value={id}>{name}</option>)}
          {keyId && !keys.some(({ id }) => id === keyId) ? <option value={keyId}>已删除的密钥 {keyId}</option> : null}
        </select>
        <label className="check-row"><input type="checkbox" checked={get("refused") === "yes"} onChange={(event) => set({ refused: event.target.checked ? "yes" : "" })} /><span>只看被拒绝的</span></label>
      </div>
      {error ? <p className="action-message error recharge-records-note" role="alert">{error}</p> : null}
      <FitTable>
        <table className="admin-data-table cards redeem-calls">
          <thead><tr><th>时间</th><th>密钥</th><th>做什么</th><th>结果</th><th>张数</th><th>{creditUnit}</th><th>来源 IP</th><th>批次</th></tr></thead>
          <tbody>
            {calls.map((call) => (
              <tr key={call.id}>
                <td data-label="时间">{shortTime(call.createdAt)}</td>
                <td data-label="密钥">{call.keyName ?? "密钥不正确"}</td>
                <td data-label="做什么">{callLabels[call.action] ?? call.action}</td>
                <td data-label="结果" className="cell-result"><span className={clsx("badge", call.error === null ? "success" : "danger")}>{callResult(call)}</span></td>
                <td data-label="张数" className={call.quantity === null ? "cell-extra" : undefined}>{call.quantity ?? "—"}</td>
                <td data-label={creditUnit} className={call.credits === null ? "cell-extra" : undefined}>{call.credits ?? "—"}</td>
                <td data-label="来源 IP" className="cell-code">{call.ip}</td>
                <td className={call.batchId ? "cell-buttons" : "cell-buttons cell-extra"}>{call.batchId ? <Link className="button" href={`/admin/redeem?batchId=${encodeURIComponent(call.batchId)}`}>打开批次</Link> : "—"}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </FitTable>
      {data && calls.length === 0 ? <div className="empty-state"><span>没有调用记录</span></div> : null}
      {!data && !error ? <ListLoading /> : null}
      {data ? <Pager total={data.total} page={page} pageSize={pageSize} unit="条" onOpen={openPage} /> : null}
    </section>
  );
}
