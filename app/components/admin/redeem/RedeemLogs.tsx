"use client";

import { useCallback, useState } from "react";
import Link from "next/link";
import { useAccount } from "@/components/account-context";
import { ListLoading, Pager } from "@/components/admin/TabbedAdmin";
import { useAdminList } from "@/components/admin/use-admin-list";
import { useUrlFilters } from "@/components/admin/use-url-filters";
import { apiJson } from "@/components/client-api";
import { shortTime } from "@/components/recharge/recharge-shared";
import { Drawer } from "@/components/ui/Drawer";
import { ClampText } from "@/components/ui/ClampText";
import { FitTable } from "@/components/ui/FitTable";
import { redeemLogActions } from "@/lib/redeem-types";
import type { RedeemLog, RedeemLogAction, RedeemLogCode } from "@/lib/redeem-types";
import { ExportDialog } from "./ExportDialog";
import type { ExportRequest } from "./ExportDialog";
import { codeStatus, logLabels } from "./labels";
import { ReloadButton, RedeemAdmin } from "./RedeemAdmin";

const pageSize = 20;
/** 这几种可以点开，看涉及哪些卡密 */
const listed: readonly RedeemLogAction[] = ["disabled", "enabled", "voided", "deleted"];

export function RedeemLogs() {
  const { creditUnit } = useAccount();
  const { get, openPage, page, search, set } = useUrlFilters();
  const [opened, setOpened] = useState<RedeemLog | null>(null);
  const [exporting, setExporting] = useState<ExportRequest | null>(null);
  const load = useCallback(() => {
    const query = new URLSearchParams(search);
    query.set("pageSize", String(pageSize));
    return apiJson<{ logs: RedeemLog[]; total: number }>(`/api/admin/redeem/logs?${query}`);
  }, [search]);
  const { data, error, loading, reload } = useAdminList(load, "操作记录没有加载出来");
  const logs = data?.logs ?? [];

  return (
    <RedeemAdmin active="logs" actions={<ReloadButton busy={loading} onClick={() => void reload()} />}>
      {error ? <p className="action-message error" role="alert">{error}</p> : null}
      <section className="panel admin-ops-panel">
        <div className="admin-filter-bar order-filter">
          <select aria-label="哪种操作" value={get("action")} onChange={(event) => set({ action: event.target.value })}>
            <option value="">全部操作</option>
            {redeemLogActions.map((action) => <option key={action} value={action}>{logLabels[action]}</option>)}
          </select>
        </div>
        <FitTable>
          <table className="admin-data-table cards redeem-logs">
            <thead><tr><th>时间</th><th>操作</th><th>操作人</th><th>张数</th><th>{creditUnit}</th><th>说明</th><th>查看</th></tr></thead>
            <tbody>
              {logs.map((log) => (
                <tr key={log.id}>
                  <td data-label="时间">{shortTime(log.createdAt)}</td>
                  <td data-label="操作"><div className="table-stack"><strong>{logLabels[log.action] ?? log.action}</strong>{log.keyId ? <small>密钥 {log.keyId}</small> : null}</div></td>
                  <td data-label="操作人" className="cell-user"><div className="table-stack"><span>{log.actorName || "—"}</span>{log.actorEmail ? <small>{log.actorEmail}</small> : null}</div></td>
                  <td data-label="张数" className={log.quantity === null ? "cell-extra" : undefined}>{log.quantity ?? "—"}</td>
                  <td data-label={creditUnit} className={log.credits === null ? "cell-extra" : undefined}>{log.credits ?? "—"}</td>
                  <td data-label="说明" className={log.detail ? "cell-text" : "cell-text cell-extra"}>{log.detail ? <ClampText lines={3}>{log.detail}</ClampText> : "—"}</td>
                  <td className="cell-buttons">
                    {listed.includes(log.action) ? <button className="button" type="button" onClick={() => setOpened(log)}>涉及的卡密</button> : null}
                    {log.action === "exported" ? <button className="button" type="button" onClick={() => setExporting({ source: { kind: "again", exportId: log.id, label: `重新下载 ${shortTime(log.createdAt)} 导出的 ${log.quantity ?? ""} 张。` } })}>重新下载</button> : null}
                    {log.batchId ? <Link className="button" href={`/admin/redeem?batchId=${encodeURIComponent(log.batchId)}`}>这一批</Link> : null}
                    {/* 按密钥处理的往往跨几个批次，这时没有批次编号 */}
                    {log.keyId ? <Link className="button" href={`/admin/redeem?keyId=${encodeURIComponent(log.keyId)}`}>这个密钥的</Link> : null}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </FitTable>
        {!data && !error ? <ListLoading /> : null}
        {data && logs.length === 0 ? <div className="empty-state"><span>没有这种记录</span></div> : null}
        {data ? <Pager total={data.total} page={page} pageSize={pageSize} unit="条" onOpen={openPage} /> : null}
      </section>
      <Drawer wide open={opened !== null} title={opened ? `${logLabels[opened.action]}的卡密` : ""} onClose={() => setOpened(null)}>
        {opened ? <LogCodes log={opened} /> : null}
      </Drawer>
      <ExportDialog request={exporting} onClose={() => { setExporting(null); void reload(); }} />
    </RedeemAdmin>
  );
}

function LogCodes({ log }: { log: RedeemLog }) {
  const { creditUnit } = useAccount();
  const [page, setPage] = useState(1);
  const load = useCallback(() => apiJson<{ codes: RedeemLogCode[]; total: number }>(`/api/admin/redeem/logs/${encodeURIComponent(log.id)}?page=${page}&pageSize=${pageSize}`), [log.id, page]);
  const { data, error } = useAdminList(load, "涉及的卡密没有加载出来");
  return (
    <div className="order-details">
      <p className="dialog-text">{shortTime(log.createdAt)}，{log.actorName}{log.actorEmail ? `（${log.actorEmail}）` : ""}。{log.detail}</p>
      {error ? <p className="action-message error" role="alert">{error}</p> : null}
      {!data && !error ? <p className="recharge-loading" role="status">正在加载…</p> : null}
      <ul className="change-list">
        {(data?.codes ?? []).map(({ code, credits, previousReason, previousStatus }) => (
          <li key={code}><code className="card-code">{code}</code><small>{credits} {creditUnit}，操作前是“{codeStatus[previousStatus].label}”{previousReason ? `（${previousReason}）` : ""}</small></li>
        ))}
      </ul>
      {data && data.total > pageSize ? <Pager total={data.total} page={page} pageSize={pageSize} unit="张" onOpen={setPage} /> : null}
    </div>
  );
}
