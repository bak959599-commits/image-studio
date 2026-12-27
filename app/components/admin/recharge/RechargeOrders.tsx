"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { RefreshCw, Search } from "lucide-react";
import { useAccount } from "@/components/account-context";
import { apiJson } from "@/components/client-api";
import { ResponseOrder } from "@/components/polling";
import { shortTime } from "@/components/recharge/recharge-shared";
import { reportFailure } from "@/components/session";
import { ClampText } from "@/components/ui/ClampText";
import { FitTable } from "@/components/ui/FitTable";
import { PhoneSheet } from "@/components/ui/PhoneSheet";
import { WrapInput } from "@/components/ui/WrapInput";
import type { AdminOrderStatus, AdminRechargeOrder } from "@/lib/recharge-types";
import { sourceLabels } from "./labels";
import { OrderBadges, OrderDrawer } from "./OrderDrawer";
import type { Freshness } from "./OrderDrawer";
import { ListLoading, Pager } from "@/components/admin/TabbedAdmin";
import { RechargeAdmin } from "./RechargeAdmin";

interface OrdersResponse {
  orders: AdminRechargeOrder[];
  total: number;
  paid: { count: number; amount: string; credits: number };
}

const pageSize = 20;
const statusOptions: Array<[value: AdminOrderStatus | "", label: string]> = [
  ["", "全部状态"],
  ["unreviewed", "平台未确认，待核实"],
  ["unconfirmed", "平台未确认，全部"],
  ["unpaid", "没有到账（待付款和已过期）"],
  ["pending", "待付款"],
  ["expired", "已过期"],
  ["paid", "已到账"],
  ["voided", "已作废"],
];

/** "2026-12-24" 当地时间的零点；days 用来取后一天，接口的 to 不包含那一刻 */
function dayStart(date: string, days = 0): string {
  const [year, month, day] = date.split("-").map(Number);
  return new Date(year, month - 1, day + days).toISOString();
}

/** 筛选条件都在地址里：别的页面可以直接链接过来，刷新后也还在 */
export function RechargeOrders() {
  const params = useSearchParams();
  const { creditUnit } = useAccount();
  const filter = (name: string): string => params.get(name) ?? "";
  const page = Math.max(1, Math.floor(Number(filter("page"))) || 1);
  const [data, setData] = useState<OrdersResponse | null>(null);
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState(filter("q"));
  const [opened, setOpened] = useState<AdminRechargeOrder | null>(null);
  const [requests] = useState(() => new ResponseOrder());
  /** 抽屉里的是不是最新状态。没有收到答复时订单可能已经入账，不能还显示“待付款”和入账的按钮 */
  const [freshness, setFreshness] = useState<Freshness>("fresh");
  const openedNo = useRef<string | null>(null);
  const search = params.toString();
  const submitted = filter("q");

  const open = useCallback((order: AdminRechargeOrder | null): void => {
    openedNo.current = order?.orderNo ?? null;
    setOpened(order);
    setFreshness("fresh");
  }, []);
  /** 只按订单号单独读这一笔，不带页面上的筛选 */
  const reread = useCallback(async (orderNo: string, quietly = false): Promise<void> => {
    if (!quietly) setFreshness("reading");
    const found = await apiJson<OrdersResponse>(`/api/admin/recharge/orders?q=${encodeURIComponent(orderNo)}&page=1&pageSize=1`).then(({ orders }) => orders.find((order) => order.orderNo === orderNo), () => undefined);
    if (openedNo.current === orderNo) {
      setFreshness(found ? "fresh" : "unknown");
      if (found) setOpened(found);
    }
  }, []);

  const load = useCallback(async (): Promise<void> => {
    const from = new URLSearchParams(search);
    const query = new URLSearchParams({ page: from.get("page") ?? "1", pageSize: String(pageSize) });
    for (const name of ["status", "account", "userId", "q"]) {
      const value = from.get(name);
      if (value) query.set(name, value);
    }
    const [since, until] = [from.get("from"), from.get("to")];
    const sent = requests.next();
    setLoading(true);
    try {
      if (since) query.set("from", dayStart(since));
      if (until) query.set("to", dayStart(until, 1));
      const loaded = await apiJson<OrdersResponse>(`/api/admin/recharge/orders?${query}`);
      if (requests.accept(sent)) {
        setData(loaded);
        setError("");
        const known = loaded.orders.find(({ orderNo }) => orderNo === openedNo.current);
        if (known) {
          setOpened(known);
          setFreshness("fresh");
        } else if (openedNo.current) {
          void reread(openedNo.current, true); // 状态变了，已经不在这个筛选的结果里
        }
      }
    } catch (caught) {
      if (requests.accept(sent)) {
        setError(reportFailure(caught, "订单没有加载出来"));
      }
    } finally {
      setLoading(false);
    }
  }, [requests, reread, search]);
  useEffect(() => void load(), [load]);
  useEffect(() => setQuery(submitted), [submitted]);

  function setFilters(change: Record<string, string>): void {
    const next = new URLSearchParams(search);
    next.delete("page");
    for (const [name, value] of Object.entries(change)) {
      if (value) next.set(name, value);
      else next.delete(name);
    }
    const query = next.toString(); // 不用 next.size，见 use-url-filters.ts
    window.history.replaceState(null, "", window.location.pathname + (query && `?${query}`));
  }

  // 从一位用户的订单里点进来时，抽屉要跟着地址变化收起
  const shownSearch = useRef(search);
  useEffect(() => {
    if (shownSearch.current !== search) {
      shownSearch.current = search;
      open(null);
    }
  }, [open, search]);

  function change(order: AdminRechargeOrder): void {
    if (openedNo.current === order.orderNo) {
      setOpened(order);
      setFreshness("fresh");
    }
    void load(); // 合计和筛选结果都可能变了
  }
  /** 订单可能已经变了，手里的是旧的：先单独读到最新状态，再刷新列表 */
  function outdated(orderNo: string): void {
    void reread(orderNo).then(load);
  }

  const orders = data?.orders ?? [];
  const chosen = [filter("status"), filter("account"), filter("from"), filter("to")].filter(Boolean).length;
  const oneUser = filter("userId");

  return (
    <RechargeAdmin
      active="orders"
      actions={<button className="button" type="button" onClick={() => void load()} disabled={loading}><RefreshCw size={16} aria-hidden="true" />{loading ? "刷新中" : "刷新"}</button>}
    >
      {error ? <p className="action-message error" role="alert">{error}</p> : null}
      <section className="admin-metric-strip" aria-label="当前筛选下已到账的合计">
        <div><span>已到账笔数</span><strong>{data?.paid.count ?? "—"}</strong></div>
        <div><span>已到账金额</span><strong>{data ? `¥${data.paid.amount}` : "—"}</strong></div>
        <div><span>已到账{creditUnit}</span><strong>{data?.paid.credits ?? "—"}</strong></div>
      </section>

      <section className="panel admin-ops-panel">
        <form
          className="admin-filter-bar order-filter"
          onSubmit={(event: FormEvent) => {
            event.preventDefault();
            setFilters({ q: query.trim() });
          }}
        >
          <div className="admin-search-field">
            <Search size={16} aria-hidden="true" />
            {/* 订单号有 32 位，手机上一行放不下，要能折行 */}
            <WrapInput value={query} aria-label="搜索订单号、交易号、用户名或邮箱" autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={200} onChange={setQuery} placeholder="搜索订单号或用户" />
          </div>
          <PhoneSheet label="筛选" summary={chosen > 0 ? `已设置 ${chosen} 项` : "全部"}>
            <select aria-label="状态" value={filter("status")} onChange={(event) => setFilters({ status: event.target.value })}>
              {statusOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
            </select>
            <select aria-label="收款账户" value={filter("account")} onChange={(event) => setFilters({ account: event.target.value })}>
              <option value="">全部收款账户</option>
              <option value="previous">更换账户之前</option>
            </select>
            <label className="date-filter">下单从<input type="date" aria-label="下单日期从" value={filter("from")} max={filter("to") || undefined} onChange={(event) => setFilters({ from: event.target.value })} /></label>
            <label className="date-filter">到<input type="date" aria-label="下单日期到" value={filter("to")} min={filter("from") || undefined} onChange={(event) => setFilters({ to: event.target.value })} /></label>
          </PhoneSheet>
          <button className="button primary" type="submit">查询</button>
        </form>
        <div className="filter-notes">
          {oneUser ? <button className="button subtle" type="button" onClick={() => setFilters({ userId: "" })}>只看{orders[0]?.userName ? `“${orders[0].userName}”` : "一位用户"}的订单，点击查看全部用户</button> : null}
          {submitted ? <button className="button subtle" type="button" onClick={() => setFilters({ q: "" })}>清除搜索条件</button> : null}
          <span>日期和合计都按下单时间算；和支付平台对账时，请看每笔的到账时间。</span>
        </div>

        <FitTable>
          <table className="admin-data-table cards recharge-orders">
            <thead>
              <tr><th>下单时间</th><th>用户</th><th>金额</th><th>状态</th><th>到账</th><th>操作</th></tr>
            </thead>
            <tbody>
              {orders.map((order) => {
                const reason = order.unconfirmedReason ?? order.voided?.reason; // 平台为什么没有确认，或为什么作废
                return (
                  <tr key={order.orderNo}>
                    <td data-label="下单时间" className="cell-ordered"><div className="table-stack"><span>{shortTime(order.createdAt)}</span><small className="cell-code">{order.orderNo}</small></div></td>
                    <td data-label="用户" className="cell-user"><div className="table-stack"><span>{order.userName ?? "已删除的用户"}</span><small>{order.userEmail}</small></div></td>
                    <td data-label="金额" className="cell-amount"><div className="table-stack"><strong>¥{order.amount}</strong><small>{order.credits} {creditUnit} · {order.payTypeLabel}</small></div></td>
                    <td data-label="状态" className="cell-status">
                      <OrderBadges order={order} />
                      {reason ? <ClampText className="order-reason">{reason}</ClampText> : null}
                    </td>
                    <td data-label="到账" className={order.paidAt ? "cell-paid" : "cell-paid is-empty"}>
                      <div className="table-stack"><span>{order.paidAt ? shortTime(order.paidAt) : "—"}</span>{order.paidVia ? <small>{sourceLabels[order.paidVia]}</small> : null}</div>
                    </td>
                    <td className="cell-buttons"><button className="button" type="button" onClick={() => open(order)}>查看和处理</button></td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </FitTable>
        {!data && !error ? <ListLoading /> : null}
        {data && orders.length === 0 ? <div className="empty-state"><span>没有符合条件的订单</span></div> : null}
        {data ? <Pager total={data.total} page={page} pageSize={pageSize} unit="笔" onOpen={(next) => {
          const query = new URLSearchParams(search);
          query.set("page", String(next));
          window.history.replaceState(null, "", `${window.location.pathname}?${query}`);
        }} /> : null}
      </section>
      <OrderDrawer order={opened} freshness={freshness} onChange={change} onOutdated={outdated} onClose={() => open(null)} />
    </RechargeAdmin>
  );
}
