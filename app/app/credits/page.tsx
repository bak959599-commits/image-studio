"use client";

import { useAccount } from "@/components/account-context";
import { CreditLedger } from "@/components/CreditLedger";
import { AreaIcon } from "@/components/tone";

export default function CreditsPage() {
  const { user } = useAccount();
  return (
    <>
      <section className="page-heading" data-area="credits">
        <div>
          <h1><AreaIcon area="credits" />消费记录</h1>
          <p>生成时先使用本月额度，用完后使用余额；失败或停止的任务会全额退回。</p>
        </div>
      </section>
      <CreditLedger key={user?.id} />
    </>
  );
}
