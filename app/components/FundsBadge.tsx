"use client";

import Link from "next/link";
import { ChevronDown } from "lucide-react";
import { useEndOtherSessions } from "@/components/end-other-sessions";
import { defaultNoticeTitle } from "@/components/notice/SiteNotice";
import { ThemePicker } from "@/components/ThemePicker";
import { Disclosure } from "@/components/ui/Disclosure";
import { formatYuan } from "@/lib/pricing";
import type { CurrentUser } from "@/lib/types";

/** 页头的账号和资金：余额与本月用量始终完整显示，点击查看明细 */
export function FundsBadge({ user, creditUnit, showYuan, topUp, onNotice, onLogout }: {
  user: CurrentUser;
  creditUnit: string;
  showYuan: boolean;
  /** 充值入口的文字，为 null 时没有入口 */
  topUp: string | null;
  /** 手机上再看一遍公告的入口，为 null 时没有；桌面上是页头里的图标 */
  onNotice: (() => void) | null;
  onLogout: () => void;
}) {
  const otherSessions = useEndOtherSessions();
  const { creditBalance, monthUsed, monthlyQuota } = user;
  const allowanceLeft = monthlyQuota === null ? null : Math.max(0, monthlyQuota - monthUsed);
  const amount = (credits: number | null): string =>
    credits === null ? "不限" : `${credits} ${creditUnit}${showYuan && credits !== 0 ? `（≈${formatYuan(credits)}）` : ""}`;

  return (
    <>
    <Disclosure
      className="funds"
      buttonClassName="funds-button"
      button={
        <>
          <span className="funds-figures">
            <strong>余额 {creditBalance} {creditUnit}</strong>
            <small>本月已用 {monthUsed} / {monthlyQuota ?? "不限"}</small>
          </span>
          <ChevronDown size={15} aria-hidden="true" />
        </>
      }
    >
      <div className="funds-owner">
        <strong>{user.name}</strong>
        <small>{user.email}</small>
      </div>
      <dl className="funds-list">
        <div><dt>本月额度</dt><dd>{amount(monthlyQuota)}</dd></div>
        <div><dt>本月已用</dt><dd>{amount(monthUsed)}</dd></div>
        <div><dt>额度剩余</dt><dd data-tone="credit">{amount(allowanceLeft)}</dd></div>
        <div><dt>余额（不过期）</dt><dd data-tone="credit">{amount(creditBalance)}</dd></div>
      </dl>
      <p>先使用本月额度，用完后使用余额。</p>
      {topUp ? <Link className="button primary" href="/recharge">{topUp}</Link> : null}
      <Link className="button" href="/credits">查看消费记录</Link>
      {onNotice ? <button className="button phone-notice" type="button" onClick={onNotice}>{defaultNoticeTitle}</button> : null}
      <ThemePicker />
      <button className="button subtle phone-logout" type="button" onClick={onLogout}>退出登录</button>
      <div className="funds-security">
        <button className="button subtle" type="button" onClick={otherSessions.start}>{otherSessions.title}</button>
        <small>{otherSessions.note}</small>
      </div>
    </Disclosure>
    {otherSessions.dialog}
    </>
  );
}
