"use client";

import { createContext, Fragment, useCallback, useContext, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useAccount } from "@/components/account-context";
import { assertSameAccount } from "./same-account";

interface AccountSwitch {
  /** 换过账号时的说明，没有换过时为空。整页会换成新账号的内容，不说明的话用户不知道发生了什么 */
  notice: string;
  /** 付款或兑换之前调用。登录的已经不是页面上写的人时抛出错误，并换成新账号的内容、写明刚才没有提交 */
  assertSame: (label: string) => Promise<void>;
}

const AccountSwitchContext = createContext<AccountSwitch>({ notice: "", assertSame: () => Promise.resolve() });

/** 放在页面标题下面 */
export function AccountSwitchNotice() {
  const { notice } = useContext(AccountSwitchContext);
  return notice ? <p className="action-message warning" role="status">{notice}</p> : null;
}

export const useAssertSame = (): AccountSwitch["assertSame"] => useContext(AccountSwitchContext).assertSame;

/** 换了账号就全部重新读取，不能把前一个人的订单留在页面上。说明记在外面，不会跟着消失 */
export function AccountSwitchBoundary({ children }: { children: ReactNode }) {
  const { refreshAccount, user } = useAccount();
  const [shownId, setShownId] = useState(user?.id);
  /** from 是换之前的账号；blocked 表示是提交时才发现的，那一次没有提交 */
  const [change, setChange] = useState<{ from: string | undefined; blocked: boolean } | null>(null);
  if (shownId !== user?.id) {
    setShownId(user?.id);
    if (shownId !== undefined && change?.from !== shownId) {
      setChange({ from: shownId, blocked: false });
    }
  }

  const assertSame = useCallback(
    async (label: string) => {
      setChange(null); // 又提交了一次，之前的说明不再适用
      const block = (): void => {
        setChange({ from: user?.id, blocked: true });
        void refreshAccount();
      };
      await assertSameAccount(user?.id, block, label);
    },
    [refreshAccount, user?.id],
  );
  const now = user && change && change.from !== user.id ? `登录的账号变了，${change.blocked ? "刚才没有提交。" : ""}现在是：${user.name}（${user.email}）。` : "";
  const notice = now && now + (change?.blocked ? "请确认要用这个账号，再重新操作。" : "页面已经换成这个账号的内容。");
  const value = useMemo(() => ({ notice, assertSame }), [assertSame, notice]);
  return (
    <AccountSwitchContext.Provider value={value}>
      <Fragment key={user?.id}>{children}</Fragment>
    </AccountSwitchContext.Provider>
  );
}
