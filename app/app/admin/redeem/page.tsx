import { Suspense } from "react";
import { RedeemCodes } from "@/components/admin/redeem/RedeemCodes";

export default function AdminRedeemPage() {
  return (
    <Suspense fallback={null}>
      <RedeemCodes />
    </Suspense>
  );
}
