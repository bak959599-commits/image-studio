import { Suspense } from "react";
import { RedeemSettings } from "@/components/admin/redeem/RedeemSettings";

export default function AdminRedeemSettingsPage() {
  return (
    <Suspense fallback={null}>
      <RedeemSettings />
    </Suspense>
  );
}
