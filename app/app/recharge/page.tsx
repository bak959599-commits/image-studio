import { Suspense } from "react";
import { RechargeClient } from "@/components/recharge/RechargeClient";

export default function RechargePage() {
  return (
    <Suspense fallback={null}>
      <RechargeClient />
    </Suspense>
  );
}
