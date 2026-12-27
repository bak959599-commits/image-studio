"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { useAccount } from "@/components/account-context";
import { DetailList, fullTime, OrderStatus } from "@/components/recharge/recharge-shared";
import { Drawer } from "@/components/ui/Drawer";
import type { AdminRechargeOrder } from "@/lib/recharge-types";
import { ConfirmPayment } from "./ConfirmPayment";
import { orderUser, reviewLabels, sourceLabels } from "./labels";
import { refreshOpenEvents } from "./open-events";
import { ReviewOrder, VoidOrder } from "./OrderDialogs";
import { CheckAnswerText, usePlatformCheck } from "./PlatformCheck";

/** 订单的状态，以及平台有没有确认、管理员的结论。列表和详情共用 */
export function OrderBadges({ order }: { order: AdminRechargeOrder }) {
  return (
    <span className="badge-row">
      <OrderStatus status={order.status} />
      {order.unconfirmed ? <span className="badge warning">平台未确认</span> : null}
      {order.review ? <span className={`badge ${order.review.result === "received" ? "success" : "neutral"}`}>{reviewLabels[order.review.result]}</span> : null}
      {order.previousAccount ? <span className="badge neutral">更换账户前</span> : null}
    </span>
  );
}

const by = ({ actorEmail, actorName, at }: { actorName: string; actorEmail: string; at?: string }): string => `${actorName}（${actorEmail}）${at ? `，${fullTime(at)}` : ""}`;

/** fresh 是最新的；reading 正在单独读取这一笔；unknown 读不到，不能再显示旧的内容 */
export type Freshness = "fresh" | "reading" | "unknown";

interface DrawerProps {
  freshness: Freshness;
  /** 收到了这笔订单的新内容，列表要跟着更新 */
  onChange: (order: AdminRechargeOrder) => void;
  /** 订单可能已经变了，要重新读取 */
  onOutdated: (orderNo: string) => void;
}

/** 订单详情和处理 */
export function OrderDrawer({ order, onClose, ...rest }: DrawerProps & { order: AdminRechargeOrder | null; onClose: () => void }) {
  return (
    <Drawer wide open={order !== null} title="订单详情" onClose={onClose}>
      {order ? <OrderDetails key={order.orderNo} order={order} {...rest} /> : null}
    </Drawer>
  );
}

function OrderDetails({ order, freshness, onChange, onOutdated }: DrawerProps & { order: AdminRechargeOrder }) {
  const { creditUnit } = useAccount();
  const { check, clear, ...platform } = usePlatformCheck(onChange);
  const [dialog, setDialog] = useState<"confirm" | "void" | "review" | null>(null);
  const [done, setDone] = useState("");
  const { manual, review, status, voided } = order;
  const isOpen = status === "pending" || status === "expired";

  useEffect(() => {
    if (platform.busy) {
      setDone("");
    }
  }, [platform.busy]);

  const dialogProps = {
    order,
    onClose: () => setDialog(null),
    onOutdated: () => onOutdated(order.orderNo),
    onDone: (saved: AdminRechargeOrder, text: string) => {
      setDialog(null);
      clear();
      setDone(text);
      onChange(saved);
      refreshOpenEvents();
    },
  };

  const content = freshness === "fresh" ? (
    <>
        <div className="order-head">
          <strong className="order-amount">¥{order.amount}</strong>
          <OrderBadges order={order} />
        </div>

        {order.unconfirmed ? (
          <div className="action-message warning">
            <strong>已经到账，但支付平台没有确认收到了钱。</strong>请点“重新核对”；平台仍然没有答复时，到平台后台看过之后标记核实结果。
            {order.unconfirmedReason ? <p className="platform-text">当时的原因：{order.unconfirmedReason}</p> : null}
          </div>
        ) : null}

        <div className="button-row">
          {status !== "voided" ? <button className="button primary" type="button" disabled={platform.busy} onClick={() => check(order.orderNo)}>{platform.busy ? "正在核对…" : "重新核对"}</button> : null}
          {isOpen ? <button className="button" type="button" disabled={platform.busy} onClick={() => setDialog("confirm")}>线下核实入账</button> : null}
          {status === "paid" ? <button className="button" type="button" disabled={platform.busy} onClick={() => setDialog("review")}>标记核实结果</button> : null}
          {isOpen ? <button className="button danger" type="button" disabled={platform.busy} onClick={() => setDialog("void")}>作废</button> : null}
        </div>
        {isOpen ? <p className="field-hint">要退款，或者改用“调整余额”补{creditUnit}：都要先作废这笔订单，再做下一步。</p> : null}

        {done ? <p className="action-message success" role="status">{done}</p> : null}
        <CheckAnswerText {...platform} />

        <DetailList
          items={[
            ["用户", orderUser(order)],
            [creditUnit, order.credits],
            ["支付方式", order.payTypeLabel],
            ["订单号", <span key="orderNo" className="order-number">{order.orderNo}</span>],
            ["平台给出的交易号", order.tradeNo && <span className="order-number">{order.tradeNo}</span>],
            ["管理员填写的编号", manual && <span className="order-number">{manual.tradeNo}</span>],
            ["下单时间", fullTime(order.createdAt)],
            ["付款截止", isOpen ? fullTime(order.expiresAt) : null],
            ["到账时间", order.paidAt && fullTime(order.paidAt)],
            ["到账方式", order.paidVia && sourceLabels[order.paidVia]],
            ["收款账户", `商户号 ${order.merchantId}，${order.gatewayUrl}`],
          ]}
        />
        {order.previousAccount ? <p className="action-message warning">这笔订单属于更换前的收款账户，要到<strong>原来的平台</strong>后台核对。在现在的平台查不到，不等于没有收款。</p> : null}

        {manual ? (
          <section className="settings-subsection">
            <h3>担保入账</h3>
            <DetailList items={[["担保人", by(manual)], ["当时不能自动确认的原因", manual.reason], ["平台当时的答复", manual.platformReply], ["备注", manual.note]]} />
          </section>
        ) : null}
        {review ? (
          <section className="settings-subsection">
            <h3>核实结果</h3>
            <DetailList items={[["结论", reviewLabels[review.result]], ["标记人", by(review)], ["备注", review.note]]} />
          </section>
        ) : null}
        {voided ? (
          <section className="settings-subsection">
            <h3>作废记录</h3>
            <DetailList items={[["原因", voided.reason], ["操作人", by(voided)]]} />
          </section>
        ) : null}

        <div className="link-row">
          <Link href={`/admin/credits?q=${order.orderNo}`}>查看这笔订单的{creditUnit}流水</Link>
          {order.userEmail ? <Link href={`/admin/users?q=${encodeURIComponent(order.userEmail)}`}>到账号管理调整余额</Link> : null}
          <Link href={`/admin/recharge?userId=${order.userId}`}>这位用户的全部订单</Link>
        </div>
    </>
  ) : freshness === "reading" ? (
    <p className="recharge-loading" role="status">正在读取这笔订单的最新状态…</p>
  ) : (
    <>
      <p className="action-message error" role="alert">读不到这笔订单的最新状态。它可能已经入账或作废，请不要按之前看到的内容处理。</p>
      <DetailList items={[["订单号", <span key="orderNo" className="order-number">{order.orderNo}</span>]]} />
      <div className="button-row"><button className="button primary" type="button" onClick={() => onOutdated(order.orderNo)}>重新读取</button></div>
    </>
  );

  return (
    <div className="order-details">
      {content}
      {/* 窗口一直留着：里面写着刚才的结果，不能因为重新读取订单而消失 */}
      <ConfirmPayment open={dialog === "confirm"} {...dialogProps} />
      <VoidOrder open={dialog === "void"} {...dialogProps} />
      <ReviewOrder open={dialog === "review"} {...dialogProps} />
    </div>
  );
}
