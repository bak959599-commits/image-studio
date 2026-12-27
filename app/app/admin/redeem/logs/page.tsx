import { Suspense } from "react";
import { RedeemLogs } from "@/components/admin/redeem/RedeemLogs";

export default function AdminRedeemLogsPage() {
  return (
    <Suspense fallback={null}>
      <RedeemLogs />
    </Suspense>
  );
}
