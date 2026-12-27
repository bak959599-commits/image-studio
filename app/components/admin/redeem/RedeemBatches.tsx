"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { Search } from "lucide-react";
import { useAccount } from "@/components/account-context";
import { ListLoading, Pager } from "@/components/admin/TabbedAdmin";
import { useAdminList } from "@/components/admin/use-admin-list";
import { useUrlFilters } from "@/components/admin/use-url-filters";
import { apiJson } from "@/components/client-api";
import { shortTime } from "@/components/recharge/recharge-shared";
import { ClampText } from "@/components/ui/ClampText";
import { FitTable } from "@/components/ui/FitTable";
import { WrapInput } from "@/components/ui/WrapInput";
import { redeemSources } from "@/lib/redeem-types";
import type { RedeemBatch } from "@/lib/redeem-types";
import { ActionDialog } from "./ActionDialog";
import type { ActionRequest } from "./ActionDialog";
import { ExportDialog } from "./ExportDialog";
import type { ExportRequest } from "./ExportDialog";
import { sourceLabels } from "./labels";
import { ReloadButton, RedeemAdmin } from "./RedeemAdmin";

const pageSize = 20;
const labelOf = ({ createdAt, note, requestId }: RedeemBatch): string => `${shortTime(createdAt)} 的批次${note || requestId ? `“${note || requestId}”` : ""}`;

export function RedeemBatches() {
  const { creditUnit } = useAccount();
  const { get, openPage, page, search, set } = useUrlFilters();
  const [requestId, setRequestId] = useState(get("requestId"));
  const [acting, setActing] = useState<ActionRequest | null>(null);
  const [exporting, setExporting] = useState<ExportRequest | null>(null);
  const submitted = get("requestId");
  useEffect(() => setRequestId(submitted), [submitted]);

  const load = useCallback(() => {
    const query = new URLSearchParams(search);
    query.set("pageSize", String(pageSize));
    return apiJson<{ batches: RedeemBatch[]; total: number }>(`/api/admin/redeem/batches?${query}`);
  }, [search]);
  const { data, error, loading, reload } = useAdminList(load, "批次没有加载出来");
  const batches = data?.batches ?? [];

  return (
    <RedeemAdmin active="batches" actions={<ReloadButton busy={loading} onClick={() => void reload()} />}>
      {error ? <p className="action-message error" role="alert">{error}</p> : null}
      <section className="panel admin-ops-panel">
        <form className="admin-filter-bar order-filter" onSubmit={(event) => { event.preventDefault(); set({ requestId: requestId.trim() }); }}>
          <div className="admin-search-field">
            <Search size={16} aria-hidden="true" />
            <WrapInput value={requestId} aria-label="按订单号（去重标识）查找，要完全相同" autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={300} onChange={setRequestId} placeholder="发卡平台的订单号" />
          </div>
          <select aria-label="来源" value={get("source")} onChange={(event) => set({ source: event.target.value })}>
            <option value="">全部来源</option>
            {redeemSources.map((source) => <option key={source} value={source}>{sourceLabels[source]}</option>)}
          </select>
          <button className="button primary" type="submit">查询</button>
        </form>
        <div className="filter-notes">
          {submitted ? <button className="button subtle" type="button" onClick={() => set({ requestId: "" })}>清除搜索条件</button> : null}
          {get("keyId") ? <button className="button subtle" type="button" onClick={() => set({ keyId: "" })}>只看一个密钥生成的，点击查看全部</button> : null}
          <span>订单号就是调用接口时传来的去重标识，要完全相同才能找到。</span>
        </div>
        <FitTable>
          <table className="admin-data-table cards redeem-batches">
            <thead><tr><th>时间</th><th>来源</th><th>备注 / 订单号</th><th>张数</th><th>{creditUnit}</th><th>已兑换</th><th>操作</th></tr></thead>
            <tbody>
              {batches.map((batch) => (
                <tr key={batch.id}>
                  <td data-label="时间"><div className="table-stack"><span>{shortTime(batch.createdAt)}</span><small>{batch.expiresAt ? `${shortTime(batch.expiresAt)} 到期` : "长期有效"}</small></div></td>
                  <td data-label="来源" className="cell-user"><div className="table-stack"><span>{sourceLabels[batch.source]}</span><small>{batch.createdBy}{batch.keyId ? `（密钥 ${batch.keyId}）` : ""}</small>{!batch.keyId && batch.createdByEmail ? <small>{batch.createdByEmail}</small> : null}</div></td>
                  <td data-label="备注 / 订单号" className={batch.note || batch.requestId ? "cell-text" : "cell-text cell-extra"}><div className="table-stack">{batch.note ? <ClampText>{batch.note}</ClampText> : <span>{batch.requestId ? "" : "—"}</span>}{batch.requestId ? <small>订单号 {batch.requestId}</small> : null}</div></td>
                  <td data-label="张数"><div className="table-stack"><span>{batch.quantity} 张</span>{batch.current.codes !== batch.quantity ? <small>现在 {batch.current.codes} 张</small> : null}</div></td>
                  <td data-label={creditUnit} className="cell-credits"><div className="table-stack"><span>{batch.totalCredits}</span><small>{batch.credits === null ? "每张不同" : `每张 ${batch.credits}`}{batch.maxUses > 1 ? `，可兑换 ${batch.maxUses} 次` : ""}</small></div></td>
                  <td data-label="已兑换"><div className="table-stack"><span>{batch.current.redeemedCodes} / {batch.current.codes} 张</span><small>{batch.current.redeemedCredits} {creditUnit}</small></div></td>
                  <td className="cell-buttons">
                    <Link className="button" href={`/admin/redeem?batchId=${encodeURIComponent(batch.id)}`}>查看卡密</Link>
                    <button className="button" type="button" onClick={() => setExporting({ source: { kind: "batch", batchId: batch.id, label: `导出${labelOf(batch)}里的卡密。` } })}>导出</button>
                    <button className="button" type="button" onClick={() => setActing({ target: { kind: "batch", batchId: batch.id, label: labelOf(batch) } })}>停用、作废…</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </FitTable>
        {!data && !error ? <ListLoading /> : null}
        {data && batches.length === 0 ? <div className="empty-state"><span>{submitted ? "没有找到这个订单号。要完全相同，不能只输入一部分。" : "还没有批次"}</span></div> : null}
        {data ? <Pager total={data.total} page={page} pageSize={pageSize} unit="批" onOpen={openPage} /> : null}
      </section>
      <ActionDialog request={acting} onClose={() => setActing(null)} onDone={() => void reload()} />
      <ExportDialog request={exporting} onClose={() => { setExporting(null); void reload(); }} />
    </RedeemAdmin>
  );
}
