"use client";

import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { Search } from "lucide-react";
import { useAccount } from "@/components/account-context";
import { ListLoading, Pager } from "@/components/admin/TabbedAdmin";
import { useAdminList } from "@/components/admin/use-admin-list";
import { useUrlFilters } from "@/components/admin/use-url-filters";
import { apiJson } from "@/components/client-api";
import { shortTime } from "@/components/recharge/recharge-shared";
import { ClampText } from "@/components/ui/ClampText";
import { FitTable } from "@/components/ui/FitTable";
import { PhoneSheet } from "@/components/ui/PhoneSheet";
import { WrapInput } from "@/components/ui/WrapInput";
import { redeemCodeStatuses, redeemSources } from "@/lib/redeem-types";
import type { AdminRedeemCode, AdminRedeemSettings, RedeemHistory, RedeemTotals } from "@/lib/redeem-types";
import { ActionDialog } from "./ActionDialog";
import type { ActionRequest } from "./ActionDialog";
import { GenerateDialog, ManualDialog } from "./AddDialogs";
import { CodeBadges, CodeDrawer, exportOf, HistoryList, pick } from "./CodeDrawer";
import { ExportDialog } from "./ExportDialog";
import type { ExportRequest } from "./ExportDialog";
import { codeStatus, redeemer, sourceLabels } from "./labels";
import { ReloadButton, RedeemAdmin } from "./RedeemAdmin";

interface CodesResponse {
  codes: AdminRedeemCode[];
  total: number;
  totals: RedeemTotals;
  history: RedeemHistory[];
}

const pageSize = 20;
const filterNames = ["status", "source", "batchId", "keyId", "userId", "exported"] as const;

export function RedeemCodes() {
  const { creditUnit } = useAccount();
  const { get, openPage, page, search, set } = useUrlFilters();
  // 搜索内容可能是完整的卡密，只放在页面里，不进地址
  const [typed, setTyped] = useState("");
  const [query, setQuery] = useState("");
  const [searchPage, setSearchPage] = useState(1);
  const [selected, setSelected] = useState<ReadonlySet<string>>(new Set());
  const [adding, setAdding] = useState<"generate" | "manual" | null>(null);
  const [acting, setActing] = useState<ActionRequest | null>(null);
  const [exporting, setExporting] = useState<ExportRequest | null>(null);
  const [opened, setOpened] = useState<string | null>(null);
  const [version, setVersion] = useState(0);
  const [limits, setLimits] = useState<Pick<AdminRedeemSettings, "enabled" | "maxQuantity" | "maxCreditsPerCode"> | null>(null);

  const filters = Object.fromEntries(filterNames.map((name) => [name, get(name)]));
  const load = useCallback(async (): Promise<CodesResponse> => {
    const from = new URLSearchParams(search);
    const wanted = Object.fromEntries(filterNames.map((name) => [name, from.get(name) ?? ""]).filter(([, value]) => value));
    if (query) {
      return apiJson<CodesResponse>("/api/admin/redeem/codes/search", { method: "POST", body: JSON.stringify({ q: query, ...wanted, page: searchPage, pageSize }) });
    }
    return apiJson<CodesResponse>(`/api/admin/redeem/codes?${new URLSearchParams({ ...wanted, page: from.get("page") ?? "1", pageSize: String(pageSize) })}`);
  }, [query, search, searchPage]);
  const { data, error, loading, reload } = useAdminList(load, "卡密没有加载出来");
  const codes = data?.codes ?? [];
  const chosen = codes.filter(({ id }) => selected.has(id));

  const linkedId = get("id"); // 例如从积分流水打开一张卡密，这里是编号，不是卡密
  useEffect(() => {
    if (linkedId) setOpened(linkedId);
  }, [linkedId]);
  useEffect(() => setSelected(new Set()), [data]);
  useEffect(() => {
    apiJson<{ settings: AdminRedeemSettings }>("/api/admin/redeem/settings").then(({ settings }) => setLimits(settings)).catch(() => undefined); // 读不到时添加按钮不可用，列表照常
  }, []);

  const changed = (): void => {
    setVersion((value) => value + 1);
    void reload();
  };
  const submitSearch = (event: FormEvent): void => {
    event.preventDefault();
    setQuery(typed.trim());
    setSearchPage(1);
  };
  const clearSearch = (): void => {
    setTyped("");
    setQuery("");
  };
  const toggle = (id: string): void => setSelected((current) => new Set(current.has(id) ? [...current].filter((item) => item !== id) : [...current, id]));
  const allChosen = codes.length > 0 && chosen.length === codes.length;
  const toggleAll = (): void => setSelected(allChosen ? new Set() : new Set(codes.map(({ id }) => id)));
  const actOnChosen = (action: ActionRequest["action"]): void => setActing({ action, target: { kind: "ids", ids: chosen.map(({ id }) => id), label: "选中的卡密" } });

  const setCount = ["status", "source", "exported"].filter((name) => get(name)).length;
  const totals = data?.totals;

  return (
    <RedeemAdmin
      active="codes"
      actions={
        <>
          <ReloadButton busy={loading} onClick={() => void reload()} />
          <button className="button" type="button" disabled={!limits} onClick={() => setAdding("manual")}>手动添加</button>
          <button className="button primary" type="button" disabled={!limits} onClick={() => setAdding("generate")}>生成卡密</button>
        </>
      }
    >
      {limits?.enabled === false ? <p className="action-message warning">卡密兑换没有开启，用户现在不能兑换。到“卡密设置”里开启。</p> : null}
      {error ? <p className="action-message error" role="alert">{error}</p> : null}
      <section className="admin-metric-strip" aria-label="当前筛选下的合计">
        <div><span>卡密张数</span><strong>{totals?.codes ?? "—"}</strong></div>
        <div><span>全部兑换完一共{creditUnit}</span><strong>{totals?.credits ?? "—"}</strong></div>
        <div><span>兑换过的张数</span><strong>{totals?.redeemedCodes ?? "—"}</strong></div>
        <div><span>已兑换{creditUnit}</span><strong>{totals?.redeemedCredits ?? "—"}</strong></div>
      </section>

      <section className="panel admin-ops-panel">
        <form className="admin-filter-bar order-filter" onSubmit={submitSearch}>
          <div className="admin-search-field">
            <Search size={16} aria-hidden="true" />
            <WrapInput value={typed} aria-label="搜索卡密，可以只输入开头几位" autoComplete="off" autoCapitalize="off" spellCheck={false} maxLength={300} onChange={setTyped} placeholder="搜索卡密" />
          </div>
          <PhoneSheet label="筛选" summary={setCount > 0 ? `已设置 ${setCount} 项` : "全部"}>
            <select aria-label="状态" value={get("status")} onChange={(event) => set({ status: event.target.value })}>
              <option value="">全部状态</option>
              {redeemCodeStatuses.map((status) => <option key={status} value={status}>{codeStatus[status].label}</option>)}
            </select>
            <select aria-label="来源" value={get("source")} onChange={(event) => set({ source: event.target.value })}>
              <option value="">全部来源</option>
              {redeemSources.map((source) => <option key={source} value={source}>{sourceLabels[source]}</option>)}
            </select>
            <select aria-label="有没有交出过" value={get("exported")} onChange={(event) => set({ exported: event.target.value })}>
              <option value="">不限交出</option>
              <option value="no">没有交出过</option>
              <option value="yes">已交出</option>
            </select>
          </PhoneSheet>
          <button className="button primary" type="submit">查询</button>
          <button className="button" type="button" onClick={() => setExporting({ source: { kind: "filter", filters, search: query, label: query || search ? "导出符合当前筛选条件的卡密。" : "导出全部没有交出过的可用卡密。" } })}>导出</button>
        </form>
        <div className="filter-notes">
          {query ? <button className="button subtle" type="button" onClick={clearSearch}>清除搜索条件</button> : null}
          {([["batchId", "只看一个批次，点击查看全部"], ["keyId", "只看一个密钥生成的，点击查看全部"], ["userId", "只看一位用户兑换过的，点击查看全部"]] as const).map(([name, label]) =>
            get(name) ? <button key={name} className="button subtle" type="button" onClick={() => set({ [name]: "" })}>{label}</button> : null,
          )}
          {/* 整个批次或密钥一起处理，不用逐页选；已经删除的密钥也从这里处理 */}
          {get("batchId") ? <button className="button subtle" type="button" onClick={() => setActing({ target: { kind: "batch", batchId: get("batchId"), label: "这一批卡密" } })}>停用、作废整个批次…</button> : null}
          {get("keyId") && !get("batchId") ? <button className="button subtle" type="button" onClick={() => setActing({ target: { kind: "key", keyId: get("keyId"), label: "这个密钥生成的全部卡密" } })}>停用、作废这个密钥生成的全部…</button> : null}
        </div>

        {chosen.length > 0 ? (
          <div className="admin-bulk-bar">
            <span className="badge">已选中 {chosen.length} 张</span>
            <PhoneSheet label="处理选中的">
              <button className="button" type="button" onClick={() => setExporting({ source: { kind: "ids", codes: chosen.map(pick), label: `选中了 ${chosen.length} 张卡密。` } })}>导出</button>
              <button className="button" type="button" onClick={() => actOnChosen("disable")}>停用</button>
              <button className="button" type="button" onClick={() => actOnChosen("enable")}>启用</button>
              <button className="button danger" type="button" onClick={() => actOnChosen("void")}>作废</button>
              <button className="button danger" type="button" onClick={() => actOnChosen("delete")}>删除</button>
            </PhoneSheet>
          </div>
        ) : null}
        <label className="model-sync-item phone-select-all"><input type="checkbox" checked={allChosen} onChange={toggleAll} />全选本页卡密</label>
        <FitTable>
          <table className="admin-data-table cards redeem-codes">
            <thead>
              <tr>
                <th><label><input type="checkbox" checked={allChosen} onChange={toggleAll} aria-label="选择本页卡密" />卡密</label></th>
                <th>{creditUnit} / 有效期</th><th>状态</th><th>兑换</th><th>来源</th><th>操作</th>
              </tr>
            </thead>
            <tbody>
              {codes.map((code) => (
                <tr key={code.id}>
                  <td className="cell-card">
                    <div className="card-cell">
                      <label className="card-pick"><input type="checkbox" checked={selected.has(code.id)} onChange={() => toggle(code.id)} aria-label={`选择 ${code.code}`} /></label>
                      <code className="card-code">{code.code}</code>
                    </div>
                  </td>
                  <td data-label={`${creditUnit} / 有效期`} className="cell-amount"><div className="table-stack"><strong>{code.credits}</strong><small>{code.expiresAt ? `${shortTime(code.expiresAt)} 到期` : "长期有效"}</small></div></td>
                  <td data-label="状态" className="cell-status"><CodeBadges code={code} />{code.disableReason ? <ClampText className="order-reason">{code.disableReason}</ClampText> : null}</td>
                  <td data-label="兑换" className="cell-user cell-used">
                    <div className="table-stack">
                      <span>{code.maxUses > 1 ? `${code.usedCount} / ${code.maxUses} 次` : code.usedCount > 0 ? "已兑换" : "没有兑换"}</span>
                      {code.lastRedemption ? <small>{redeemer(code.lastRedemption)}，{shortTime(code.lastRedemption.redeemedAt)}</small> : null}
                    </div>
                  </td>
                  <td data-label="来源" className="cell-user cell-source"><div className="table-stack"><span>{sourceLabels[code.source]}</span><small>{[code.createdBy, shortTime(code.createdAt), code.note].filter(Boolean).join("，")}</small></div></td>
                  <td className="cell-buttons">
                    <button className="button" type="button" onClick={() => setExporting(exportOf(code))}>复制</button>
                    <button className="button" type="button" onClick={() => setOpened(code.id)}>查看和处理</button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </FitTable>
        {!data && !error ? <ListLoading /> : null}
        {data && codes.length === 0 ? <NoCodes searched={query !== ""} history={data.history} /> : null}
        {data ? <Pager total={data.total} page={query ? searchPage : page} pageSize={pageSize} unit="张" onOpen={query ? setSearchPage : openPage} /> : null}
      </section>

      <CodeDrawer
        id={opened}
        version={version}
        onAct={setActing}
        onExport={setExporting}
        onClose={() => {
          setOpened(null);
          if (linkedId) set({ id: "" });
        }}
      />
      {limits ? (
        <>
          <GenerateDialog open={adding === "generate"} limits={limits} onClose={() => setAdding(null)} onSaved={changed} onExport={setExporting} />
          <ManualDialog open={adding === "manual"} limits={limits} onClose={() => setAdding(null)} onSaved={changed} onExport={setExporting} />
        </>
      ) : null}
      <ActionDialog request={acting} onClose={() => setActing(null)} onDone={changed} />
      <ExportDialog request={exporting} onClose={() => { setExporting(null); changed(); }} />
    </RedeemAdmin>
  );
}

/** 没有结果。用完整的卡密搜索时，说明它是不是被删除过，还是从来没有过 */
function NoCodes({ searched, history }: { searched: boolean; history: RedeemHistory[] }) {
  if (history.length === 0) {
    return <div className="empty-state"><span>{searched ? "没有找到。搜索完整的卡密或开头几位；如果输入的就是完整的卡密，说明从来没有过这一张。" : "没有符合条件的卡密"}</span></div>;
  }
  const [last] = history;
  return (
    <div className="redeem-history">
      {last.action === "deleted" ? <p className="action-message info">这张卡密已于 {shortTime(last.at)} 被 {last.actorName}{last.actorEmail ? `（${last.actorEmail}）` : ""} 删除。</p> : null}
      <HistoryList history={history} />
    </div>
  );
}
