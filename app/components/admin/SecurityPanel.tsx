"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { alertText } from "@/components/admin/redeem/labels";
import { apiJson } from "@/components/client-api";
import { useEndOtherSessions } from "@/components/end-other-sessions";
import { fullTime } from "@/components/recharge/recharge-shared";
import type { AdminRechargeSettings } from "@/lib/recharge-types";
import type { AdminRedeemSettings, RedeemAlert } from "@/lib/redeem-types";

type Alerts = Pick<AdminRechargeSettings, "recentAdmins" | "securityAlerts"> & { redeemAlerts: RedeemAlert[] };

const grantLabels = { created: "新建", promoted: "提升为管理员", enabled: "重新启用" } as const;

/**
 * 可能有人在盗用管理员、接口密钥，或在猜卡密。支付设置、卡密设置和接口密钥页的最上面都放，内容相同。
 * version 变化时重新读取。读不到时不提示：页面自己的内容会报错
 */
export function SecurityPanel({ version = 0, onKeysPage = false }: { version?: number; onKeysPage?: boolean }) {
  const { dialog, note, start, title } = useEndOtherSessions();
  const [{ recentAdmins, redeemAlerts, securityAlerts }, setAlerts] = useState<Alerts>({ recentAdmins: [], securityAlerts: [], redeemAlerts: [] });

  useEffect(() => {
    apiJson<{ settings: AdminRechargeSettings }>("/api/admin/recharge/settings")
      .then(({ settings }) => setAlerts((current) => ({ ...current, recentAdmins: settings.recentAdmins, securityAlerts: settings.securityAlerts })))
      .catch(() => undefined);
    apiJson<{ settings: AdminRedeemSettings }>("/api/admin/redeem/settings")
      .then(({ settings }) => setAlerts((current) => ({ ...current, redeemAlerts: settings.alerts })))
      .catch(() => undefined);
  }, [version]);

  return (
    <section className="panel">
      <div className="panel-body form-stack">
        {securityAlerts.length > 0 ? (
          <div className="action-message error" role="alert">
            <strong>近 7 天可能有人在猜管理员的密码：</strong>
            <ul className="dialog-list">
              {securityAlerts.map(({ at, count, email, kind, name }) => (
                <li key={`${kind}-${email}`}>
                  {kind === "password_exhausted"
                    ? `有人在 ${name}（${email}）的某次登录里连续输错 10 次确认密码，那次登录已被强制退出`
                    : `${name}（${email}）的账号一小时内登录失败达到 30 次，请换成足够长的随机密码`}
                  。{count > 1 ? `一共 ${count} 次，最近一次 ` : ""}{fullTime(at)}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        {redeemAlerts.length > 0 ? (
          <div className="action-message warning">
            <strong>卡密和接口密钥需要留意：</strong>
            <ul className="dialog-list">
              {redeemAlerts.map((alert, index) => <li key={`${alert.kind}-${alert.keyName}-${index}`}>{alertText(alert)}。最近一次 {fullTime(alert.at)}</li>)}
            </ul>
            {onKeysPage ? null : <p><Link href="/admin/redeem/keys">查看接口密钥和调用记录</Link></p>}
          </div>
        ) : null}
        {recentAdmins.length > 0 ? (
          <div className="action-message warning">
            <strong>近 7 天新增的管理员。如果不是你操作的，请立即处理：</strong>
            <ul className="dialog-list">
              {recentAdmins.map(({ action, active, actorEmail, actorName, at, email, name, userId }) => (
                <li key={`${userId}-${action}-${at}`}>
                  {name}（{email}），{grantLabels[action]}，{fullTime(at)}，操作人 {actorName}（{actorEmail}）{active ? "" : "。现在已不是可用的管理员"}
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <div className="security-action">
          <button className="button" type="button" onClick={start}>{title}</button>
          <span className="field-hint">怀疑登录被盗用时使用。{note}</span>
        </div>
      </div>
      {dialog}
    </section>
  );
}
