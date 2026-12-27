"use client";

import { createContext, useContext } from "react";
import type { CreditSettings, CurrentUser } from "@/lib/types";

interface AccountState extends CreditSettings {
  user: CurrentUser | null;
  siteSubtitle: string;
  /** 现在的站点图标的地址。网站没有给出时为 null */
  siteIconUrl: string | null;
  /** 图标是管理员上传的，不是默认的 */
  siteIconCustom: boolean;
  /** 增加积分的两种方式是否开启，相互独立；都关闭时不显示充值的入口 */
  rechargeEnabled: boolean;
  redeemEnabled: boolean;
  /**
   * 重新读取账号、额度和余额，例如提交任务或任务结束后。发现已经退出登录时，由外壳转到登录页（登录后回到原地址）。
   * 请求失败时保持原样，不抛出错误；返回的 Promise 在读取结束后完成
   */
  refreshAccount: () => Promise<void>;
  /**
   * 同上，但发现已经退出登录时不离开页面，只在页面顶部提示，写了一半的内容还在。
   * 不是用户点出来的读取都用它：切回这个标签页，以及定时同步遇到 401
   */
  checkAccount: () => Promise<void>;
  /** 重新读取站点设置，例如开启或关闭充值后 */
  refreshSite: () => void;
}

export const AccountContext = createContext<AccountState>({
  user: null,
  siteSubtitle: "",
  siteIconUrl: null,
  siteIconCustom: false,
  rechargeEnabled: false,
  redeemEnabled: false,
  creditUnit: "积分",
  creditShowYuan: true,
  refreshAccount: () => Promise.resolve(),
  checkAccount: () => Promise.resolve(),
  refreshSite: () => undefined,
});

/** 充值入口的文字；两种方式都没有开启时为 null，入口不出现。只开了卡密时，充值页直接是兑换 */
export function topUpLabel({ rechargeEnabled, redeemEnabled }: Pick<AccountState, "rechargeEnabled" | "redeemEnabled">): string | null {
  return rechargeEnabled ? "充值" : redeemEnabled ? "兑换卡密" : null;
}

export function useAccount(): AccountState {
  return useContext(AccountContext);
}
