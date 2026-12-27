"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { RefreshCw } from "lucide-react";
import { ApiError, apiJson } from "@/components/client-api";
import { ResponseOrder } from "@/components/polling";
import { DetailList, fullTime, OrderStatus } from "@/components/recharge/recharge-shared";
import { reportFailure } from "@/components/session";
import { DialogNote } from "@/components/ui/DialogNote";
import { Drawer } from "@/components/ui/Drawer";
import type { RechargeEvent, RechargeEventCategory } from "@/lib/recharge-types";
import { eventTitles, sourceLabels } from "./labels";
import { setOpenEvents } from "./open-events";
import { CheckAnswerText, usePlatformCheck } from "./PlatformCheck";
import { ListLoading, Pager } from "@/components/admin/TabbedAdmin";
import { RechargeAdmin } from "./RechargeAdmin";

interface EventsResponse {
  events: RechargeEvent[];
  total: number;
  actionTotal: number;
}

const pageSize = 20;

export function RechargeEvents() {
  const [filter, setFilter] = useState<{ category: RechargeEventCategory; status: "open" | "resolved" | ""; page: number }>({ category: "action", status: "open", page: 1 });
  const [data, setData] = useState<EventsResponse | null>(null);
  const [error, setError] = useState("");
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(false);
  const [checking, setChecking] = useState<RechargeEvent | null>(null);
  const [resolving, setResolving] = useState<RechargeEvent | null>(null);
  const [requests] = useState(() => new ResponseOrder());

  const load = useCallback(async (): Promise<void> => {
    const sent = requests.next();
    setLoading(true);
    try {
      const loaded = await apiJson<EventsResponse>(`/api/admin/recharge/events?category=${filter.category}&status=${filter.status}&page=${filter.page}&pageSize=${pageSize}`);
      setOpenEvents(loaded.actionTotal);
      if (requests.accept(sent)) {
        setData(loaded);
        setError("");
      }
    } catch (caught) {
      if (requests.accept(sent)) {
        setError(reportFailure(caught, "异常通知没有加载出来"));
      }
    } finally {
      setLoading(false);
    }
  }, [filter, requests]);
  useEffect(() => void load(), [load]);

  // 核对之后，记录可能自动消失，处理办法也可能变了
  const { check, clear, ...platform } = usePlatformCheck(() => void load());
  const events = data?.events ?? [];

  return (
    <RechargeAdmin
      active="events"
      actions={<button className="button" type="button" onClick={() => void load()} disabled={loading}><RefreshCw size={16} aria-hidden="true" />{loading ? "刷新中" : "刷新"}</button>}
    >
      {error ? <p className="action-message error" role="alert">{error}</p> : null}
      {message ? <p className="action-message success" role="status">{message}</p> : null}
      <section className="panel admin-ops-panel">
        <div className="admin-filter-bar event-filter">
          <div className="segmented two" role="group" aria-label="种类">
            {([["action", `需要处理${data && data.actionTotal > 0 ? ` ${data.actionTotal}` : ""}`], ["info", "仅供参考"]] as const).map(([category, label]) => (
              <button key={category} type="button" className={filter.category === category ? "active" : undefined} aria-pressed={filter.category === category} onClick={() => setFilter({ ...filter, category, page: 1 })}>{label}</button>
            ))}
          </div>
          <select aria-label="是否处理过" value={filter.status} onChange={(event) => setFilter({ ...filter, status: event.target.value as typeof filter.status, page: 1 })}>
            <option value="open">未处理</option>
            <option value="resolved">已处理</option>
            <option value="">全部</option>
          </select>
        </div>
        <div className="event-list">
          {events.map((event) => (
            <EventCard
              key={event.id}
              event={event}
              onCheck={() => {
                setChecking(event);
                check(event.orderNo);
              }}
              onResolve={() => setResolving(event)}
            />
          ))}
        </div>
        {!data && !error ? <ListLoading /> : null}
        {data && events.length === 0 ? <div className="empty-state"><span>{filter.category === "action" && filter.status === "open" ? "没有需要处理的异常通知" : "没有符合条件的记录"}</span></div> : null}
        {data ? <Pager total={data.total} page={filter.page} pageSize={pageSize} unit="条" onOpen={(page) => setFilter({ ...filter, page })} /> : null}
      </section>

      <Drawer center open={checking !== null} title="重新核对" onClose={() => { setChecking(null); clear(); }}>
        <p className="dialog-text">订单 <span className="order-number">{checking?.orderNo}</span></p>
        <CheckAnswerText {...platform} />
        <div className="dialog-actions">
          <Link className="button" href={`/admin/recharge?q=${encodeURIComponent(checking?.orderNo ?? "")}`}>查看订单</Link>
          <button className="button primary" type="button" onClick={() => { setChecking(null); clear(); }}>知道了</button>
        </div>
      </Drawer>
      <Drawer center open={resolving !== null} title="标记已处理" onClose={() => setResolving(null)}>
        {resolving ? (
          <ResolveForm
            event={resolving}
            onClose={() => setResolving(null)}
            onDone={(text) => {
              setResolving(null);
              setMessage(text);
              void load();
            }}
          />
        ) : null}
      </Drawer>
    </RechargeAdmin>
  );
}

/** 记录里的字段都来自外部请求，只当纯文本显示；没有验签的可能是任何人伪造的，要说清楚 */
function EventCard({ event, onCheck, onResolve }: { event: RechargeEvent; onCheck: () => void; onResolve: () => void }) {
  const { advice, category, count, order, resolved, verified } = event;
  return (
    <article className={`event-card${verified ? "" : " unverified"}`}>
      <div className="event-head">
        <h3>{eventTitles[event.reason] ?? event.reason}</h3>
        <span className="badge-row">
          {resolved ? <span className="badge success">已处理</span> : category === "action" ? <span className="badge warning">需要处理</span> : <span className="badge neutral">仅供参考</span>}
          {verified ? <span className="badge neutral">签名有效</span> : <span className="badge danger">没有通过验签</span>}
        </span>
      </div>
      {verified ? null : <p className="action-message error">下面的内容没有通过签名验证，可能是任何人伪造的。不能单凭它入账，要到支付平台后台核对。</p>}
      {advice ? (
        <div className="event-advice">
          <strong>处理办法</strong>
          <p className="platform-text">{advice}</p>
        </div>
      ) : null}
      {order ? (
        <div className="event-order">
          <span>订单现在</span>
          <OrderStatus status={order.status} />
          {order.unconfirmed ? <span className="badge warning">平台未确认</span> : null}
          {order.isCredited === null ? null : <span>{order.isCredited ? "这条记录里的交易号就是到账的那一笔" : "这条记录里的交易号不是到账的那一笔"}</span>}
        </div>
      ) : null}
      <DetailList
        items={[
          ["用户", event.userName && `${event.userName}（${event.userEmail}）`],
          ["订单号", event.orderNo && <span className="order-number">{event.orderNo}</span>],
          ["通知里的交易号", event.tradeNo && <span className="order-number">{event.tradeNo}</span>],
          ["订单上的另一个交易号", event.otherTradeNo && <span className="order-number">{event.otherTradeNo}</span>],
          ["订单现在的交易号", order?.tradeNo && order.tradeNo !== event.tradeNo && order.tradeNo !== event.otherTradeNo ? <span className="order-number">{order.tradeNo}</span> : null],
          ["用了同一个交易号的订单", event.relatedOrderNo && <Link className="order-number" href={`/admin/recharge?q=${encodeURIComponent(event.relatedOrderNo)}`}>{event.relatedOrderNo}</Link>],
          ["通知里的金额", event.amount],
          ["商户号", event.merchantId],
          ["通知里的状态", event.tradeStatus],
          ["补充说明", event.detail && <span className="platform-text">{event.detail}</span>],
          ["来源", sourceLabels[event.source] ?? event.source],
          ["时间", count > 1 ? `${fullTime(event.firstSeenAt)} 到 ${fullTime(event.lastSeenAt)}，共 ${count} 次` : fullTime(event.lastSeenAt)],
          ["处理", resolved && `${resolved.actorName}（${resolved.actorEmail}），${fullTime(resolved.at)}`],
          ["处理备注", resolved?.note],
        ]}
      />
      {order || !resolved ? (
        <div className="button-row">
          {order ? <button className="button" type="button" onClick={onCheck}>重新核对</button> : null}
          {order ? <Link className="button" href={`/admin/recharge?q=${encodeURIComponent(event.orderNo)}`}>查看订单</Link> : null}
          {resolved ? null : <button className="button" type="button" onClick={onResolve}>标记已处理</button>}
        </div>
      ) : null}
    </article>
  );
}

function ResolveForm({ event, onClose, onDone }: { event: RechargeEvent; onClose: () => void; onDone: (text: string) => void }) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");

  async function submit(): Promise<void> {
    setBusy(true);
    setProblem("");
    try {
      await apiJson(`/api/admin/recharge/events/${encodeURIComponent(event.id)}/resolve`, { method: "POST", body: JSON.stringify({ note: note.trim() }) });
      onDone("已标记为处理过。");
    } catch (caught) {
      if (caught instanceof ApiError && caught.code === "event_not_found") {
        onDone("这条记录已经自动清除，例如订单刚刚由支付平台确认到账。"); // 不算错误
        return;
      }
      setBusy(false);
      setProblem(reportFailure(caught, "标记没有成功", "没有收到结果，可能已经标记。再点一次没有影响，会保留第一次的备注。"));
    }
  }

  return (
    <form
      className="form-stack"
      onSubmit={(submitted) => {
        submitted.preventDefault();
        void submit();
      }}
    >
      <p className="dialog-text">请先按“处理办法”做完，再标记。标记只是记下处理过，不会改动订单和余额。</p>
      <div className="field">
        <label htmlFor="resolveNote">备注（可选）</label>
        <input id="resolveNote" className="input" autoComplete="off" maxLength={200} value={note} disabled={busy} placeholder="例如：已在平台退款" onChange={(change) => setNote(change.target.value)} />
      </div>
      {problem ? <DialogNote tone="error" note={problem} /> : null}
      <div className="dialog-actions">
        <button className="button" type="button" onClick={onClose} disabled={busy}>取消</button>
        <button className="button primary" type="submit" disabled={busy}>{busy ? "正在保存…" : "标记已处理"}</button>
      </div>
    </form>
  );
}
