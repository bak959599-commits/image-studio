import { Suspense } from "react";
import { RechargeOrders } from "@/components/admin/recharge/RechargeOrders";

export default function AdminRechargePage() {
  return (
    <Suspense fallback={null}>
      <RechargeOrders />
    </Suspense>
  );
}
