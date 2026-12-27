"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { ChevronLeft, ChevronRight, RefreshCw } from "lucide-react";
import clsx from "clsx";
import { useAccount } from "@/components/account-context";
import { apiJson } from "@/components/client-api";
import { reportFailure } from "@/components/session";
import { creditsPerYuan, formatYuan, markupLabel } from "@/lib/pricing";
import type { CreditEntryType, UserFunds } from "@/lib/credit-ledger";
import type { PublicCreditEntry } from "@/lib/types";
import { FitTable } from "@/components/ui/FitTable";
import { WrapInput } from "@/components/ui/WrapInput";
import { ModelName } from "@/components/tone";

const typeLabels: Record<CreditEntryType, string> = {
  consume: "消费",
  refund: "退回",
  topup: "充值",
  adjustment: "调整",
  monthly_reset: "额度重置",
};

const pageSize = 30;

interface LedgerResponse {
  entries: PublicCreditEntry[];
  total: number;
  funds: UserFunds | null;
  /** 只有管理员接口返回 */
  usdCnyRate?: number;
}

/** 任务的报价、实收和上游成本，用于核对加价；同一任务只在消费流水上显示一次 */
function TaskCost({ entry, usdCnyRate }: { entry: PublicCreditEntry; usdCnyRate?: number }) {
  const { creditUnit } = useAccount();
  const { taskCharged, taskQuoted, upstreamCostUsd, usagePriced } = entry;
  if (entry.type !== "consume" || taskCharged === null) {
    return null;
  }
  const markup = usdCnyRate ? markupLabel(taskCharged, upstreamCostUsd, usdCnyRate) : null;
  return (
    <>
      {usagePriced ? <><br /><small>按量计费：预计 {taskQuoted}，实际消耗 {taskCharged}</small></> : null}
      {usdCnyRate && taskCharged > 0 ? (
        <><br /><small>
          {upstreamCostUsd === null
            ? "上游没有返回成本"
            : `上游成本 $${upstreamCostUsd.toFixed(6)} ≈ ${(upstreamCostUsd * usdCnyRate * creditsPerYuan).toFixed(1)} ${creditUnit}，实收 ${taskCharged}${markup ? `（${markup}）` : ""}`}
        </small></>
      ) : null}
    </>
  );
}

function signed(value: number): string {
  return value > 0 ? `+${value}` : String(value);
}

/** 积分流水。admin 时显示用户列，并支持按用户和备注（包括其中的订单号）搜索 */
export function CreditLedger({ admin = false }: { admin?: boolean }) {
  const { creditShowYuan, creditUnit } = useAccount();
  const [data, setData] = useState<LedgerResponse | null>(null);
  const [type, setType] = useState("");
  const params = useSearchParams();
  const linked = (name: string): string | null => (admin ? params.get(name) : null);
  const [query, setQuery] = useState(linked("q") ?? ""); // 例如充值订单页的“查看这笔订单的流水”
  const [page, setPage] = useState(1);
  const [userId, setUserId] = useState(linked("userId"));
  const [error, setError] = useState("");

  const load = useCallback(async (): Promise<void> => {
    const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
    if (type) params.set("type", type);
    if (admin && query.trim()) params.set("q", query.trim());
    if (admin && userId) params.set("userId", userId);
    try {
      setData(await apiJson<LedgerResponse>(`${admin ? "/api/admin/credits/ledger" : "/api/credits/ledger"}?${params}`));
      setError("");
    } catch (caught) {
      setError(reportFailure(caught, "消费记录加载失败"));
    }
  }, [admin, page, query, type, userId]);

  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 200);
    return () => window.clearTimeout(timer);
  }, [load]);

  const totalPages = Math.max(1, Math.ceil((data?.total ?? 0) / pageSize));
  const funds = data?.funds;

  return (
    <>
      {funds ? (
        <section className="admin-metric-strip" aria-label="当前资金">
          <div><span>本月额度</span><strong>{funds.monthlyAllowance ?? "不限"}</strong></div>
          <div><span>本月已用</span><strong>{funds.allowanceUsed}</strong></div>
          <div><span>额度剩余</span><strong data-tone="credit">{funds.allowanceLeft ?? "不限"}</strong></div>
          <div><span>余额（不过期）</span><strong data-tone="credit">{funds.balance}</strong></div>
        </section>
      ) : null}
      <section className="panel admin-ops-panel">
        <div className="panel-body form-stack">
          <div className="model-catalog-toolbar">
            <label className="model-sync-item">
              类型
              <select className="select" value={type} onChange={(event) => { setType(event.target.value); setPage(1); }}>
                <option value="">全部</option>
                {Object.entries(typeLabels).map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            </label>
            {admin ? (
              <WrapInput aria-label="搜索用户或备注" placeholder="搜索用户、邮箱或备注" value={query} onChange={(value) => { setQuery(value); setPage(1); }} />
            ) : null}
            {userId ? (
              <button className="button subtle" type="button" onClick={() => { setUserId(null); setPage(1); }}>只看单个用户，点击查看全部</button>
            ) : null}
            <button className="button" type="button" onClick={() => void load()}>
              <RefreshCw size={16} aria-hidden="true" />
              刷新
            </button>
          </div>
          {error ? <div className="toast-line error">{error}</div> : null}
          <FitTable>
            <table className="admin-data-table cards ledger">
              <thead>
                <tr>
                  <th className="cell-sticky">时间</th>
                  {admin ? <th>用户</th> : null}
                  <th>类型</th>
                  <th>{creditUnit}</th>
                  <th>来自额度 / 余额</th>
                  <th>变动后余额</th>
                  <th>说明</th>
                </tr>
              </thead>
              <tbody>
                {(data?.entries ?? []).map((entry) => (
                  <tr key={entry.id}>
                    <td className="cell-sticky">{new Date(entry.createdAt).toLocaleString("zh-CN", { hour12: false })}</td>
                    {admin ? <td className="cell-user">{entry.userName ?? "已删除用户"}<br /><small>{entry.userEmail}</small></td> : null}
                    <td className="cell-type"><span className="badge" data-entry={entry.type}>{typeLabels[entry.type]}</span></td>
                    <td className={clsx("ledger-amount", entry.credits > 0 && "positive", entry.credits < 0 && "negative")}>
                      <strong>{signed(entry.credits)}</strong>
                      {creditShowYuan && entry.credits !== 0 ? <small> ≈{formatYuan(Math.abs(entry.credits))}</small> : null}
                    </td>
                    <td data-label="来自额度 / 余额">{signed(entry.allowanceDelta)} / {signed(entry.balanceDelta)}</td>
                    <td data-label="变动后余额">{entry.balanceAfter}</td>
                    <td className="cell-text">
                      {entry.note}
                      {entry.modelName ? <><br /><small><ModelName name={entry.modelName} />{entry.images ? ` · ${entry.images} 张` : ""}</small></> : null}
                      <TaskCost entry={entry} usdCnyRate={data?.usdCnyRate} />
                      {entry.actorName ? <><br /><small>操作人：{entry.actorName}</small></> : null}
                      {admin && entry.rechargeOrderNo ? <><br /><Link className="ledger-link" href={`/admin/recharge?q=${entry.rechargeOrderNo}`}>查看订单</Link></> : null}
                      {admin && entry.redeemCodeId ? <><br /><Link className="ledger-link" href={`/admin/redeem?id=${entry.redeemCodeId}`}>查看卡密</Link></> : null}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            {!data && !error ? <div className="empty-state" role="status"><span>正在加载…</span></div> : null}
            {data && data.entries.length === 0 ? <div className="empty-state"><span>暂无记录</span></div> : null}
          </FitTable>
          {data ? <div className="admin-pagination">
            <span>共 {data.total} 条，第 {page} / {totalPages} 页</span>
            <button className="button" type="button" onClick={() => setPage(page - 1)} disabled={page <= 1}>
              <ChevronLeft size={16} aria-hidden="true" />上一页
            </button>
            <button className="button" type="button" onClick={() => setPage(page + 1)} disabled={page >= totalPages}>
              下一页<ChevronRight size={16} aria-hidden="true" />
            </button>
          </div> : null}
        </div>
      </section>
    </>
  );
}
