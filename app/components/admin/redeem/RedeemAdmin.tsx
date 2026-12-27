"use client";

import type { ReactNode } from "react";
import { RefreshCw } from "lucide-react";
import { TabbedAdmin } from "@/components/admin/TabbedAdmin";

const tabs = [
  { key: "codes", href: "/admin/redeem", label: "卡密", description: "生成、添加和处理卡密。卖给用户后，用户在充值页兑换。" },
  { key: "batches", href: "/admin/redeem/batches", label: "批次", description: "每次生成或添加的一批。买家报订单号来查时，从这里找。" },
  { key: "keys", href: "/admin/redeem/keys", label: "接口密钥", description: "给脚本或发卡平台自动生成卡密用。只卖固定库存的话不需要。" },
  { key: "logs", href: "/admin/redeem/logs", label: "操作记录", description: "谁在什么时候生成、导出、停用、作废或删除过，永久保留。" },
  { key: "settings", href: "/admin/redeem/settings", label: "卡密设置", description: "总开关、购买链接和各项上限。" },
] as const;

/** “卡密管理”下的各页 */
export function RedeemAdmin({ active, actions, children }: { active: (typeof tabs)[number]["key"]; actions?: ReactNode; children: ReactNode }) {
  return <TabbedAdmin section="cards" label="卡密管理" tabs={tabs} active={active} actions={actions}>{children}</TabbedAdmin>;
}

export const ReloadButton = ({ busy, onClick }: { busy: boolean; onClick: () => void }) => (
  <button className="button" type="button" onClick={onClick} disabled={busy}><RefreshCw size={16} aria-hidden="true" />{busy ? "刷新中" : "刷新"}</button>
);
