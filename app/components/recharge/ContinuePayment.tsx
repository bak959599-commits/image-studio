"use client";

import { useCallback, useEffect, useState } from "react";
import { useAccount } from "@/components/account-context";
import { reportFailure } from "@/components/session";
import { Drawer } from "@/components/ui/Drawer";
import type { RechargeOrder } from "@/lib/recharge-types";
import { checkIntervalMs, isForeign, payDecision } from "./order-watch";
import type { CheckResponse } from "./order-watch";
import { payingOrder } from "./paying-order";
import { goToPayment, orderApi, useRestored } from "./recharge-shared";

type Step = { name: "checking" } | { name: "failed"; text: string } | { name: "answered"; answer: CheckResponse } | { name: "leaving"; answer: CheckResponse };

/**
 * “继续付款”：先向平台核对，确认没有付过才跳转。通知丢失时用户其实已经付了款，有的平台再打开付款链接会再收一次钱。
 * onClose 里要重新读取订单：核对时可能已经到账。
 */
export function ContinuePayment({ order, onClose }: { order: Pick<RechargeOrder, "orderNo" | "amount"> | null; onClose: () => void }) {
  return (
    <Drawer center open={order !== null} title="继续付款" onClose={onClose}>
      {order ? <ContinueSteps key={order.orderNo} order={order} onClose={onClose} /> : null}
    </Drawer>
  );
}

function ContinueSteps({ order: { orderNo, amount }, onClose }: { order: Pick<RechargeOrder, "orderNo" | "amount">; onClose: () => void }) {
  const { creditUnit, refreshAccount, user } = useAccount();
  const [step, setStep] = useState<Step>({ name: "checking" });

  /** 用户自己查过账单，确认没有付过 */
  const [sure, setSure] = useState(false);
  /** 刚核对过，服务端几秒内不接受再核对 */
  const [resting, setResting] = useState(false);
  useEffect(() => {
    if (resting) {
      const timer = window.setTimeout(() => setResting(false), checkIntervalMs);
      return () => window.clearTimeout(timer);
    }
  }, [resting]);

  const check = useCallback(() => {
    let current = true;
    setStep({ name: "checking" });
    setSure(false);
    orderApi.check(orderNo).then(
      (answer) => {
        if (answer.order.status === "paid") {
          refreshAccount();
        }
        if (answer.order.status === "paid" || answer.order.status === "voided") {
          payingOrder.clear(orderNo);
        }
        if (current) {
          setStep({ name: "answered", answer });
          setResting(true);
        }
      },
      (caught: unknown) => {
        if (isForeign(caught)) {
          payingOrder.clear(orderNo);
          void refreshAccount(); // 换过账号了，整页会跟着重新读取
        }
        if (current) {
          setStep({ name: "failed", text: isForeign(caught) ? "这笔订单不属于当前账号" : reportFailure(caught, "核对没有完成") });
        }
      },
    );
    return () => {
      current = false;
    };
  }, [orderNo, refreshAccount]);

  useEffect(() => check(), [check]);
  useRestored(onClose);

  if (step.name === "checking") {
    return <p className="dialog-text" role="status">正在向支付平台核对这笔订单有没有付过款…</p>;
  }
  if (step.name === "failed") {
    return (
      <>
        <p className="action-message error" role="alert">{step.text}</p>
        <div className="dialog-actions">
          <button className="button" type="button" onClick={onClose}>关闭</button>
          <button className="button primary" type="button" onClick={check}>重新核对</button>
        </div>
      </>
    );
  }

  const { message, order, result } = step.answer;
  const { payUrl } = order;
  // 核对期间可能刚好由通知到账，以订单为准
  const decision = order.status === "paid" ? "paid" : payDecision(result, payUrl);
  const unchecked = decision === "wait" || decision === "unknown";
  if ((decision !== "confirm" && !unchecked) || (!payUrl && !unchecked)) {
    return (
      <>
        <p className={`action-message ${decision === "paid" ? "success" : "info"}`} role="status">
          {decision === "paid" ? `这笔订单已经付过款，${order.credits} ${creditUnit}已经到账。` : message}
        </p>
        {decision === "closed" ? <p className="dialog-text">这笔订单不能继续付款了，可能更换过收款账户，或充值已经关闭。请联系管理员。</p> : null}
        <div className="dialog-actions"><button className="button primary" type="button" onClick={onClose}>知道了</button></div>
      </>
    );
  }
  const leaving = step.name === "leaving";
  const pay = (): void => {
    setStep({ name: "leaving", answer: step.answer });
    if (payUrl) goToPayment(orderNo, payUrl);
  };
  if (unchecked) {
    return (
      <>
        <div className="action-message warning" role="status">
          <strong>这次没有核对成功，不知道是否已经付过。</strong>
          <p>{message}</p>
          <p>已经付过的话不要再付，过一会儿再核对，到账后会显示在这里。</p>
        </div>
        {decision === "unknown" && payUrl ? (
          <label className="check-row">
            <input type="checkbox" checked={sure} disabled={leaving} onChange={(event) => setSure(event.target.checked)} />
            <span>我查过支付宝或微信的账单，这一笔 ¥{amount} 确实没有付过</span>
          </label>
        ) : null}
        <div className="dialog-actions">
          <button className="button" type="button" onClick={onClose} disabled={leaving}>先不付</button>
          {sure && decision === "unknown" ? <button className="button" type="button" onClick={pay} disabled={leaving}>{leaving ? "正在跳转…" : "仍然去付款"}</button> : null}
          <button className="button primary" type="button" onClick={check} disabled={leaving || resting}>{resting ? "过几秒再核对" : "重新核对"}</button>
        </div>
      </>
    );
  }
  return (
    <>
      <p className="action-message info" role="status">{message}</p>
      <p className="dialog-text">付款 ¥{amount}，充值到：{user?.name}（{user?.email}）</p>
      <div className="dialog-actions">
        <button className="button" type="button" onClick={onClose} disabled={leaving}>先不付</button>
        <button
          className="button primary"
          type="button"
          disabled={leaving}
          onClick={pay}
        >
          {leaving ? "正在跳转…" : "确认还没有付过，继续付款"}
        </button>
      </div>
    </>
  );
}
