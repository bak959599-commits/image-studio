"use client";

import { useAccount } from "@/components/account-context";
import { CreditLedger } from "@/components/CreditLedger";
import { AdminShell } from "@/components/admin/AdminShell";

export default function AdminCreditsPage() {
  const { creditUnit } = useAccount();
  return (
    <AdminShell
      active="credits"
      title={`${creditUnit}流水`}
      description="所有用户的消费、退回、充值和调整记录。增加或扣减余额请到账号管理页“调整余额”；用户自助充值没有到账时，请到充值订单里处理。"
    >
      <CreditLedger admin />
    </AdminShell>
  );
}
