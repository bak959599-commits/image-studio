"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { apiJson } from "@/components/client-api";
import { reportFailure } from "@/components/session";
import { AreaIcon } from "@/components/tone";
import type { RechargeOrder } from "@/lib/recharge-types";
import { AccountSwitchBoundary, AccountSwitchNotice } from "./account-switch";
import { isForeign } from "./order-watch";
import { OrderResult } from "./OrderResult";
import { payingOrder } from "./paying-order";
import { RecordList } from "./RecordList";
import { useRecords } from "./recharge-shared";
import { TopUp } from "./TopUp";

/** /recharge：充值页；?order=订单号：这笔订单的结果；?returned=1：平台跳回但没有带订单号 */
export function RechargeClient() {
  return <AccountSwitchBoundary><RechargeViews /></AccountSwitchBoundary>;
}

function RechargeViews() {
  const params = useSearchParams();
  const orderNo = params.get("order");
  if (orderNo) {
    return <ResultPage><OrderResult key={orderNo} orderNo={orderNo} /></ResultPage>;
  }
  return params.get("returned") === "1" ? <ReturnedPage /> : <TopUp />;
}

function ResultPage({ children }: { children: React.ReactNode }) {
  return (
    <div className="recharge-page">
      <section className="page-heading" data-area="topup">
        <div>
          <h1><AreaIcon area="topup" />充值结果</h1>
          <p>是否到账以这里显示的为准。</p>
        </div>
        <Link className="button" href="/recharge">返回充值</Link>
      </section>
      <AccountSwitchNotice />
      {children}
    </div>
  );
}

/** 先用去付款前记下的订单；没有记下时用最近一笔，它不一定是刚付的那笔，要让用户能改选 */
function ReturnedPage() {
  const [saved] = useState(() => payingOrder.read());
  const [latest, setLatest] = useState<RechargeOrder | null | undefined>(undefined);
  const [problem, setProblem] = useState("");

  useEffect(() => {
    if (saved) {
      return;
    }
    apiJson<{ orders: RechargeOrder[] }>("/api/recharge/orders?page=1&pageSize=1")
      .then(({ orders }) => setLatest(orders[0] ?? null))
      .catch((caught: unknown) => (isForeign(caught) ? setLatest(null) : setProblem(reportFailure(caught, "没有找到刚才的订单"))));
  }, [saved]);

  if (saved) {
    return <ResultPage><OrderResult orderNo={saved} /></ResultPage>;
  }
  if (problem) {
    return <ResultPage><p className="action-message error" role="alert">{problem}</p></ResultPage>;
  }
  if (latest === undefined) {
    return <ResultPage><p className="recharge-loading" role="status">正在查找刚才的订单…</p></ResultPage>;
  }
  return latest ? <GuessedResult order={latest} /> : <TopUp />;
}

function GuessedResult({ order }: { order: RechargeOrder }) {
  const records = useRecords();
  return (
    <ResultPage>
      <p className="action-message info">
        支付平台没有说明付的是哪一笔，下面是你最近的一笔订单（订单号 {order.orderNo}，<span className="no-break">¥{order.amount}</span>）。如果刚付的不是这一笔，请在下面的充值记录里选择。
      </p>
      <OrderResult orderNo={order.orderNo} />
      <RecordList records={records} />
    </ResultPage>
  );
}
