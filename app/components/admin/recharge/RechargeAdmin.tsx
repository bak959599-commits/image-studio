"use client";

import type { ReactNode } from "react";
import { TabbedAdmin } from "@/components/admin/TabbedAdmin";
import { useOpenEvents } from "./open-events";

const tabs = [
  { key: "orders", href: "/admin/recharge", label: "充值订单", description: "查看每笔充值，处理没有到账、需要退款和平台没有确认的订单。" },
  { key: "events", href: "/admin/recharge/events", label: "异常通知", description: "支付平台发来的、不能直接入账的通知。按每条写明的办法处理。" },
  { key: "settings", href: "/admin/recharge/settings", label: "支付设置", description: "收款账户、支付方式和金额。修改收款账户需要输入登录密码。" },
] as const;

/** “充值管理”下的各页 */
export function RechargeAdmin({ active, actions, children }: { active: (typeof tabs)[number]["key"]; actions?: ReactNode; children: ReactNode }) {
  const openEvents = useOpenEvents();
  return <TabbedAdmin section="payments" label="充值管理" tabs={tabs} active={active} counts={{ events: openEvents }} actions={actions}>{children}</TabbedAdmin>;
}
