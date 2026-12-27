import { Suspense } from "react";
import { RedeemBatches } from "@/components/admin/redeem/RedeemBatches";

export default function AdminRedeemBatchesPage() {
  return (
    <Suspense fallback={null}>
      <RedeemBatches />
    </Suspense>
  );
}
