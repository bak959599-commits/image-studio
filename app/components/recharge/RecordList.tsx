"use client";

import { useState } from "react";
import Link from "next/link";
import { useAccount } from "@/components/account-context";
import { FitTable } from "@/components/ui/FitTable";
import type { RechargeOrder } from "@/lib/recharge-types";
import { ContinuePayment } from "./ContinuePayment";
import { fullTime, OrderStatus, recordsPageSize } from "./recharge-shared";
import type { Records } from "./recharge-shared";

export function RecordList({ records: { open, orders, page, problem, reload, total } }: { records: Records }) {
  const { creditUnit } = useAccount();
  const [continuing, setContinuing] = useState<RechargeOrder | null>(null);
  const totalPages = Math.max(1, Math.ceil(total / recordsPageSize));
  return (
    <section className="panel admin-ops-panel">
      <div className="panel-header"><h2>充值记录</h2></div>
      {problem ? <p className="action-message error recharge-records-note" role="alert">{problem}</p> : null}
      {orders === null && !problem ? <p className="recharge-loading" role="status">正在加载…</p> : null}
      {orders?.length === 0 ? <p className="recharge-loading">还没有充值记录</p> : null}
      {orders && orders.length > 0 ? (
        <FitTable>
          <table className="admin-data-table cards">
            <thead><tr><th>下单时间</th><th>金额</th><th>{creditUnit}</th><th>支付方式</th><th>状态</th><th>订单号</th><th>操作</th></tr></thead>
            <tbody>
              {orders.map((order) => (
                <tr key={order.orderNo}>
                  <td data-label="下单时间">{fullTime(order.createdAt)}</td>
                  <td data-label="金额"><strong>¥{order.amount}</strong></td>
                  <td data-label={creditUnit}>{order.credits}</td>
                  <td data-label="支付方式">{order.payTypeLabel}</td>
                  <td data-label="状态"><OrderStatus status={order.status} /></td>
                  <td data-label="订单号" className="cell-code">{order.orderNo}</td>
                  <td className="cell-buttons">
                    {order.status === "pending" ? <button className="button" type="button" onClick={() => setContinuing(order)}>继续付款</button> : null}
                    <Link className="button subtle" href={`/recharge?order=${order.orderNo}`}>{order.status === "paid" || order.status === "voided" ? "查看" : "核对付款"}</Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </FitTable>
      ) : null}
      {totalPages > 1 ? (
        <div className="admin-pagination">
          <span>共 {total} 笔，第 {page} / {totalPages} 页</span>
          <button className="button" type="button" onClick={() => open(page - 1)} disabled={page <= 1}>上一页</button>
          <button className="button" type="button" onClick={() => open(page + 1)} disabled={page >= totalPages}>下一页</button>
        </div>
      ) : null}
      <ContinuePayment order={continuing} onClose={() => { setContinuing(null); reload(); }} />
    </section>
  );
}
