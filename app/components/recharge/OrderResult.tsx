"use client";

import { useEffect, useRef, useState } from "react";
import Link from "next/link";
import { useAccount } from "@/components/account-context";
import { ApiError, errorText } from "@/components/client-api";
import { reportFailure, switchAccount } from "@/components/session";
import { usePageVisible } from "@/components/ui/use-page-visible";
import { ContinuePayment } from "./ContinuePayment";
import { describeResult } from "./order-text";
import { isSettled, OrderWatch } from "./order-watch";
import type { WatchView } from "./order-watch";
import { payingOrder } from "./paying-order";
import { CopyButton, DetailList, fullTime, orderApi, ToneBadge } from "./recharge-shared";

const loading: WatchView = { order: null, outcome: null, phase: "loading", checking: false, coolingDown: false, problem: null };

/** 盯住一笔订单，直到到账、作废或 2 分钟后。到账后刷新页头的余额 */
function useOrderWatch(orderNo: string) {
  const { refreshAccount } = useAccount();
  const [view, setView] = useState(loading);
  const [round, setRound] = useState(0);
  const watch = useRef<OrderWatch | null>(null);
  const visible = usePageVisible();
  const { order, phase, problem } = view;
  const status = order?.status;

  useEffect(() => {
    const current = new OrderWatch(orderNo, orderApi, setView);
    watch.current = current;
    setView(loading);
    current.start();
    return () => current.close();
  }, [orderNo, round]);

  useEffect(() => {
    if (visible) {
      watch.current?.resume();
    }
  }, [visible]);

  useEffect(() => {
    if (phase === "foreign" || (status && isSettled({ status }))) {
      payingOrder.clear(orderNo);
    }
    if (status === "paid") {
      void refreshAccount();
    }
  }, [orderNo, phase, refreshAccount, status]);

  useEffect(() => {
    if (problem instanceof ApiError && problem.status === 401) {
      reportFailure(problem, "请重新登录");
    }
  }, [problem]);

  return {
    view,
    checkNow: () => void watch.current?.checkNow(),
    readNow: () => watch.current?.resume(),
    restart: () => setRound((value) => value + 1),
  };
}

export function OrderResult({ orderNo }: { orderNo: string }) {
  const { creditUnit, user } = useAccount();
  const { checkNow, readNow, restart, view } = useOrderWatch(orderNo);
  const [continuing, setContinuing] = useState(false);
  const result = describeResult(view, creditUnit);
  const { checking, coolingDown, order, phase, problem } = view;

  if (phase === "foreign") {
    return <ForeignOrder />;
  }
  if (!order || !result) {
    return problem !== null ? (
      <section className="panel recharge-result">
        <p className="action-message error" role="alert">{errorText(problem, "订单没有读取成功")}</p>
        {phase === "idle" ? <div className="button-row"><button className="button primary" type="button" onClick={restart}>重新读取</button></div> : <p className="field-hint">正在重试…</p>}
      </section>
    ) : (
      <p className="recharge-loading" role="status">正在读取订单…</p>
    );
  }

  const isPaid = order.status === "paid";
  return (
    <section className="panel recharge-result" aria-live="polite">
      <div className="recharge-result-head">
        <ToneBadge badge={result.badge} />
        <h2>{result.title}</h2>
        <p>{result.text}</p>
        {result.notice ? <p className="action-message info">{result.notice}</p> : null}
        {problem !== null && phase === "waiting" ? <p className="error-text">暂时连不上服务器，正在重试…</p> : null}
        {problem !== null && phase === "idle" ? <p className="action-message error">{errorText(problem, "核对没有完成")}</p> : null}
        {order.status === "pending" && !order.payUrl ? (
          <p className="field-hint">这笔订单不能继续付款了，可能更换过收款账户，或充值已经关闭。没有付过款的话不用处理，需要帮助请联系管理员。</p>
        ) : null}
      </div>

      <div className="button-row">
        {result.canCheck ? (
          <button className="button primary" type="button" onClick={checkNow} disabled={checking || coolingDown}>{checking ? "正在核对…" : "我已付款"}</button>
        ) : null}
        {result.canCheck && order.status === "pending" && order.payUrl ? (
          <button className="button" type="button" onClick={() => setContinuing(true)}>还没付，继续付款</button>
        ) : null}
        {isPaid ? <Link className="button primary" href="/">去生成图片</Link> : null}
        {isPaid ? <Link className="button" href="/credits">查看消费记录</Link> : null}
      </div>

      <DetailList
        items={[
          ["付款金额", `¥${order.amount}`],
          [isPaid ? "到账" : "应到账", `${order.credits} ${creditUnit}`],
          ["充值到", `${user?.name}（${user?.email}）`],
          ["支付方式", order.payTypeLabel],
          ["下单时间", fullTime(order.createdAt)],
          ["到账时间", order.paidAt && fullTime(order.paidAt)],
          ["订单号", <span key="orderNo" className="order-number">{order.orderNo}<CopyButton text={order.orderNo}>复制</CopyButton></span>],
        ]}
      />
      <ContinuePayment order={continuing ? order : null} onClose={() => { setContinuing(false); readNow(); }} />
    </section>
  );
}

/** 付款后平台可能在另一个浏览器里打开结果页，那里登录的可能是别的账号 */
function ForeignOrder() {
  const { refreshAccount, user } = useAccount();
  const [known, setKnown] = useState(false); // 两个窗口并排时，页面上的名字可能已经不是现在登录的人
  useEffect(() => {
    void refreshAccount().then(() => setKnown(true));
  }, [refreshAccount]);
  const [state, setState] = useState<{ busy: boolean; problem: string }>({ busy: false, problem: "" });
  if (!known) {
    return <p className="recharge-loading" role="status">正在核对当前账号…</p>;
  }
  return (
    <section className="panel recharge-result">
      <div className="recharge-result-head">
        <span className="badge warning">换账号查看</span>
        <h2>这笔订单不属于当前账号</h2>
        <p>这笔订单不属于当前账号：{user?.name}（{user?.email}）。请换账号登录后查看。</p>
        {state.problem ? <p className="action-message error" role="alert">{state.problem}</p> : null}
      </div>
      <div className="button-row">
        <button
          className="button primary"
          type="button"
          disabled={state.busy}
          onClick={() => {
            setState({ busy: true, problem: "" });
            switchAccount().catch((caught: unknown) => setState({ busy: false, problem: errorText(caught, "没有退出成功，请再试一次") }));
          }}
        >
          {state.busy ? "正在退出…" : "换账号登录"}
        </button>
      </div>
    </section>
  );
}
