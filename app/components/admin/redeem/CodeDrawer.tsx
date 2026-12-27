"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { useAccount } from "@/components/account-context";
import { Pager } from "@/components/admin/TabbedAdmin";
import { apiJson } from "@/components/client-api";
import { DetailList, fullTime } from "@/components/recharge/recharge-shared";
import { reportFailure } from "@/components/session";
import { Drawer } from "@/components/ui/Drawer";
import type { AdminRedeemCode, RedeemHistory, RedeemRecord } from "@/lib/redeem-types";
import type { ActionRequest } from "./ActionDialog";
import type { ExportRequest } from "./ExportDialog";
import { codeStatus, historyLabels, redeemer, sourceLabels, statusLabel } from "./labels";

interface CodeResponse {
  code: AdminRedeemCode;
  history: RedeemHistory[];
  redemptions: RedeemRecord[];
  total: number;
}

const pageSize = 20;

export function CodeBadges({ code }: { code: AdminRedeemCode }) {
  return (
    <span className="badge-row">
      <span className={`badge ${codeStatus[code.status].tone}`}>{statusLabel(code)}</span>
      {code.exportedAt ? <span className="badge neutral">已交出</span> : null}
    </span>
  );
}

/** 给处理窗口用：对这一张操作 */
export const targetOf = (code: AdminRedeemCode): ActionRequest["target"] => ({ kind: "ids", ids: [code.id], label: `卡密 ${code.code}` });
export const pick = ({ exportedAt, id, status }: AdminRedeemCode) => ({ id, status, isOut: exportedAt !== null });
/** 复制这一张。可用、又没有交出过的直接导出；其他情况先说明 */
export const exportOf = (code: AdminRedeemCode): ExportRequest => ({
  source: { kind: "ids", codes: [pick(code)], label: `卡密 ${code.code}` },
  ...(code.status === "active" && !code.exportedAt ? { start: "copy" as const } : {}),
});

/** 一张卡密的兑换记录和操作经过。version 变化时重新读取 */
export function CodeDrawer({ id, version, onAct, onExport, onClose }: {
  id: string | null;
  version: number;
  onAct: (request: ActionRequest) => void;
  onExport: (request: ExportRequest) => void;
  onClose: () => void;
}) {
  return (
    <Drawer wide open={id !== null} title="卡密详情" onClose={onClose}>
      {id ? <CodeDetails key={id} id={id} version={version} onAct={onAct} onExport={onExport} /> : null}
    </Drawer>
  );
}

function CodeDetails({ id, version, onAct, onExport }: { id: string; version: number; onAct: (request: ActionRequest) => void; onExport: (request: ExportRequest) => void }) {
  const { creditUnit } = useAccount();
  const [page, setPage] = useState(1);
  const [data, setData] = useState<CodeResponse | null>(null);
  const [error, setError] = useState("");

  const load = useCallback(() => {
    apiJson<CodeResponse>(`/api/admin/redeem/codes/${encodeURIComponent(id)}?page=${page}&pageSize=${pageSize}`)
      .then((loaded) => {
        setData(loaded);
        setError("");
      })
      .catch((caught: unknown) => {
        setData(null);
        setError(reportFailure(caught, "卡密没有加载出来"));
      });
  }, [id, page]);
  useEffect(load, [load, version]);

  if (error || !data) {
    return error ? <p className="action-message error" role="alert">{error}</p> : <p className="recharge-loading" role="status">正在加载…</p>;
  }
  const { code, history, redemptions, total } = data;
  const act = (action: ActionRequest["action"]): void => onAct({ target: targetOf(code), action });
  return (
    <div className="order-details">
      <div className="order-head">
        <code className="card-code large">{code.code}</code>
        <CodeBadges code={code} />
      </div>
      <div className="button-row">
        <button className="button primary" type="button" onClick={() => onExport(exportOf(code))}>复制</button>
        {code.status === "active" ? <button className="button" type="button" onClick={() => act("disable")}>停用</button> : null}
        {code.status === "disabled" ? <button className="button" type="button" onClick={() => act("enable")}>启用</button> : null}
        {code.status !== "used" && code.status !== "voided" ? <button className="button danger" type="button" onClick={() => act("void")}>作废</button> : null}
        {code.usedCount === 0 && code.status !== "voided" ? <button className="button danger" type="button" onClick={() => act("delete")}>删除</button> : null}
      </div>
      <p className="field-hint">买家要退款时用“作废”，它是永久的；“停用”之后还可能被启用。</p>
      <DetailList
        items={[
          [creditUnit, code.credits],
          ["已兑换", code.maxUses > 1 ? `${code.usedCount} / ${code.maxUses} 次` : `${code.usedCount} 次`],
          ["有效期到", code.expiresAt ? fullTime(code.expiresAt) : "长期有效"],
          ["来源", `${sourceLabels[code.source]}，${code.createdBy}`],
          ["创建时间", fullTime(code.createdAt)],
          ["交出时间", code.exportedAt ? fullTime(code.exportedAt) : "没有交出过"],
          ["停用时间", code.disabledAt && fullTime(code.disabledAt)],
          ["作废时间", code.voidedAt && fullTime(code.voidedAt)],
          ["停用或作废的原因", code.disableReason],
          ["批次备注", code.note],
        ]}
      />
      <section className="settings-subsection">
        <h3>兑换记录</h3>
        {redemptions.length === 0 ? <p className="field-hint">还没有人兑换。</p> : null}
        <ul className="change-list">
          {redemptions.map((record) => (
            <li key={`${record.userId}-${record.redeemedAt}`}><span>{redeemer(record)}，{record.credits} {creditUnit}</span><small>{fullTime(record.redeemedAt)}</small></li>
          ))}
        </ul>
        {total > pageSize ? <Pager total={total} page={page} pageSize={pageSize} unit="次" onOpen={setPage} /> : null}
      </section>
      {history.length > 0 ? (
        <section className="settings-subsection">
          <h3>停用、启用和作废的经过</h3>
          <HistoryList history={history} />
        </section>
      ) : null}
      <div className="link-row"><Link href={`/admin/redeem?batchId=${encodeURIComponent(code.batchId)}`}>查看同一批的卡密</Link></div>
    </div>
  );
}

export function HistoryList({ history }: { history: RedeemHistory[] }) {
  return (
    <ul className="change-list">
      {history.map(({ action, actorEmail, actorName, at, detail, logId, previousReason, previousStatus }) => (
        <li key={logId}>
          <span><strong>{historyLabels[action]}</strong>，操作前是“{codeStatus[previousStatus].label}”{previousReason ? `（${previousReason}）` : ""}</span>
          <span>{detail}</span>
          <small>{fullTime(at)}，{actorName}{actorEmail ? `（${actorEmail}）` : ""}</small>
        </li>
      ))}
    </ul>
  );
}
