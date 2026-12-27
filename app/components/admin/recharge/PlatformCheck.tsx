"use client";

import { useRef, useState } from "react";
import { ApiError, apiJson } from "@/components/client-api";
import { reportFailure } from "@/components/session";
import { DialogNote } from "@/components/ui/DialogNote";
import type { AdminRechargeOrder, RechargeCheckResult } from "@/lib/recharge-types";
import { checkLabels } from "./labels";
import { refreshOpenEvents } from "./open-events";

interface CheckAnswer {
  order: AdminRechargeOrder;
  result: RechargeCheckResult;
  message: string | null;
}

/** 页面上的订单已经过时：别人处理过，或平台的通知刚好到了 */
export const isOutdated = (caught: unknown): boolean => caught instanceof ApiError && ["already_paid", "order_voided", "not_paid"].includes(caught.code ?? "");

export const adminOrderPath = (orderNo: string): string => `/api/admin/recharge/orders/${encodeURIComponent(orderNo)}`;

/** “重新核对”：到支付平台查一次。核对后异常通知可能自动消失，角标一起刷新 */
export function usePlatformCheck(onAnswer: (order: AdminRechargeOrder) => void) {
  const [state, setState] = useState<{ busy: boolean; answer: CheckAnswer | null; problem: string }>({ busy: false, answer: null, problem: "" });
  const round = useRef(0);

  function check(orderNo: string): void {
    round.current += 1;
    const mine = round.current;
    setState({ busy: true, answer: null, problem: "" });
    apiJson<CheckAnswer>(`${adminOrderPath(orderNo)}/check`, { method: "POST" })
      .then(
        (answer) => {
          onAnswer(answer.order);
          return { busy: false, answer, problem: "" };
        },
        (caught: unknown) => ({ busy: false, answer: null, problem: reportFailure(caught, "核对没有完成") }),
      )
      .then((next) => {
        refreshOpenEvents();
        if (mine === round.current) {
          setState(next);
        }
      });
  }

  function clear(): void {
    round.current += 1; // 还在路上的答复不再显示
    setState({ busy: false, answer: null, problem: "" });
  }

  return { ...state, check, clear };
}

/** 平台现在的答复。message 里有平台的原话和处理办法，完整显示 */
export function CheckAnswerText({ busy, answer, problem }: { busy: boolean; answer: CheckAnswer | null; problem: string }) {
  if (busy) {
    return <DialogNote tone="info" note="正在向支付平台查询，最长约 16 秒…" />;
  }
  if (problem) {
    return <DialogNote tone="error" note={problem} />;
  }
  if (!answer) {
    return null;
  }
  const { message, order, result } = answer;
  return (
    <DialogNote tone={result === "paid" ? "success" : result === "mismatch" || result === "abnormal" ? "error" : "info"} note={`${result}${message}`}>
      <strong>{checkLabels[result]}</strong>
      {message ? <p>{message}</p> : null}
      {order.status === "paid" && result !== "paid" ? <p>订单仍是“已到账”，上面是支付平台现在的答复。</p> : null}
    </DialogNote>
  );
}
