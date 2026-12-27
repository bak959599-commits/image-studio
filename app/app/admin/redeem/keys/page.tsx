import { Suspense } from "react";
import { RedeemKeys } from "@/components/admin/redeem/RedeemKeys";

export default function AdminRedeemKeysPage() {
  return (
    <Suspense fallback={null}>
      <RedeemKeys />
    </Suspense>
  );
}
