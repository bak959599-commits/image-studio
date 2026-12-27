"use client";

import { useCallback, useEffect, useState } from "react";
import type { ReactNode } from "react";
import { apiJson, copyTextToClipboard } from "@/components/client-api";
import { reportFailure } from "@/components/session";
import { isForeign } from "./order-watch";
import type { CheckResponse, OrderApi } from "./order-watch";
import { statusLabels } from "./order-text";
import type { ResultText } from "./order-text";
import { payingOrder } from "./paying-order";
import type { RechargeOrder, RechargeStatus } from "@/lib/recharge-types";

const orderPath = (orderNo: string): string => `/api/recharge/orders/${encodeURIComponent(orderNo)}`;

export const orderApi: OrderApi = {
  read: async (orderNo) => (await apiJson<{ order: RechargeOrder }>(orderPath(orderNo))).order,
  check: (orderNo) => apiJson<CheckResponse>(`${orderPath(orderNo)}/check`, { method: "POST" }),
};

/** 记下订单号，再在当前页去支付平台付款。跳回时平台可能不带订单号 */
export function goToPayment(orderNo: string, payUrl: string): void {
  if (!/^https?:\/\//i.test(payUrl)) {
    throw new Error("付款地址不正确");
  }
  payingOrder.save(orderNo);
  window.location.href = payUrl;
}

/** 从支付平台按“返回”回到本页时，浏览器可能直接恢复离开前的画面，按钮还停在“正在跳转” */
export function useRestored(reset: () => void): void {
  useEffect(() => {
    const restore = (event: PageTransitionEvent): void => {
      if (event.persisted) {
        reset();
      }
    };
    window.addEventListener("pageshow", restore);
    return () => window.removeEventListener("pageshow", restore);
  }, [reset]);
}

export function ToneBadge({ badge }: { badge: ResultText["badge"] }) {
  return badge.tone === "processing" ? (
    <span className="badge"><span className="status-dot processing" aria-hidden="true" />{badge.label}</span>
  ) : (
    <span className={`badge ${badge.tone}`}>{badge.label}</span>
  );
}

export const OrderStatus = ({ status }: { status: RechargeStatus }) => <ToneBadge badge={statusLabels[status]} />;

/** 复制后按钮文字变成“已复制” */
export function CopyButton({ text, children }: { text: string; children: string }) {
  const [state, setState] = useState<"idle" | "done" | "failed">("idle");
  useEffect(() => {
    if (state === "idle") {
      return;
    }
    const timer = window.setTimeout(() => setState("idle"), 2_500);
    return () => window.clearTimeout(timer);
  }, [state]);
  return (
    <button className="button subtle" type="button" onClick={() => copyTextToClipboard(text).then(() => setState("done"), () => setState("failed"))}>
      <span role="status">{state === "done" ? "已复制" : state === "failed" ? "复制失败，请长按选择" : children}</span>
    </button>
  );
}

/** 一行一项的明细；没有内容的项不显示 */
export function DetailList({ items }: { items: Array<[label: string, value: ReactNode]> }) {
  return (
    <dl className="detail-list">
      {items.filter(([, value]) => value !== null && value !== undefined && value !== "").map(([label, value]) => (
        <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
      ))}
    </dl>
  );
}

export const fullTime = (value: string): string => new Date(value).toLocaleString("zh-CN", { hour12: false });

/** 列表里用，不到秒 */
export const shortTime = (value: string): string => new Date(value).toLocaleString("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });

export const recordsPageSize = 10;

export interface Records {
  orders: RechargeOrder[] | null;
  total: number;
  page: number;
  problem: string;
  open: (page: number) => void;
  reload: () => void;
}

/** 自己的充值记录。从来没有下过单、充值又关闭时，接口返回 403，按没有记录处理 */
export function useRecords(): Records {
  const [data, setData] = useState<{ orders: RechargeOrder[] | null; total: number; page: number }>({ orders: null, total: 0, page: 1 });
  const [problem, setProblem] = useState("");

  const open = useCallback((page: number) => {
    apiJson<{ orders: RechargeOrder[]; total: number }>(`/api/recharge/orders?page=${page}&pageSize=${recordsPageSize}`)
      .then(({ orders, total }) => {
        setData({ orders, total, page });
        setProblem("");
      })
      .catch((caught: unknown) => {
        if (isForeign(caught)) {
          setData({ orders: [], total: 0, page: 1 });
        } else {
          setProblem(reportFailure(caught, "充值记录没有加载出来"));
        }
      });
  }, []);

  useEffect(() => open(1), [open]);
  return { ...data, problem, open, reload: () => open(data.page) };
}
