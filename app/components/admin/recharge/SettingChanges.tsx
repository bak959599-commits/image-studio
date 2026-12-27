"use client";

import { useCallback, useEffect, useState } from "react";
import { apiJson } from "@/components/client-api";
import { fullTime } from "@/components/recharge/recharge-shared";
import { reportFailure } from "@/components/session";
import type { RechargeSettingChange } from "@/lib/recharge-types";
import { settingLabels } from "./labels";
import { Pager } from "@/components/admin/TabbedAdmin";

const pageSize = 10;

/** 支付设置的修改记录。version 变化时重新读取 */
export function SettingChanges({ version }: { version: number }) {
  const [onlyAccount, setOnlyAccount] = useState(false);
  const [page, setPage] = useState(1);
  const [data, setData] = useState<{ changes: RechargeSettingChange[]; total: number } | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(() => {
    apiJson<{ changes: RechargeSettingChange[]; total: number }>(`/api/admin/recharge/settings/changes?${onlyAccount ? "scope=account&" : ""}page=${page}&pageSize=${pageSize}`)
      .then((loaded) => {
        setData(loaded);
        setError("");
      })
      .catch((caught: unknown) => setError(reportFailure(caught, "修改记录没有加载出来")));
  }, [onlyAccount, page]);
  useEffect(load, [load, version]);

  return (
    <section className="panel admin-ops-panel">
      <div className="panel-header">
        <h2>修改记录</h2>
        <label className="check-row">
          <input type="checkbox" checked={onlyAccount} onChange={(event) => { setOnlyAccount(event.target.checked); setPage(1); }} />
          <span>只看开关和收款账户的修改</span>
        </label>
      </div>
      <div className="panel-body">
        {error ? <p className="action-message error" role="alert">{error}</p> : null}
        <ul className="change-list">
          {(data?.changes ?? []).map(({ actorEmail, actorName, changedAt, changes, id }) => (
            <li key={id}>
              <small>{fullTime(changedAt)}，{actorName}（{actorEmail}）</small>
              {changes.map(({ after, before, field }) => (
                <div className="change-row" key={field}>
                  <span>{settingLabels[field] ?? field}</span>
                  {/* 密钥的前后值从不返回 */}
                  {before === null && after === null ? <span>已修改</span> : <span><del>{before || "（空）"}</del> → <ins>{after || "（空）"}</ins></span>}
                </div>
              ))}
            </li>
          ))}
        </ul>
        {data && data.changes.length === 0 ? <p className="recharge-loading">还没有修改记录</p> : null}
      </div>
      {data && data.total > pageSize ? <Pager total={data.total} page={page} pageSize={pageSize} unit="条" onOpen={setPage} /> : null}
    </section>
  );
}
