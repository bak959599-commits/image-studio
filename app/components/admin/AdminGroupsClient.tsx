"use client";

import { useEffect, useMemo, useState } from "react";
import { RefreshCw, Save, ShieldCheck, Users } from "lucide-react";
import type { PublicUserGroup } from "@/lib/types";
import { apiJson, errorText } from "@/components/client-api";
import { reportFailure } from "@/components/session";
import { ListLoading } from "@/components/admin/TabbedAdmin";
import { WrapInput } from "@/components/ui/WrapInput";
import { FitTable } from "@/components/ui/FitTable";
import { AdminShell } from "./AdminShell";

interface GroupsResponse {
  groups: PublicUserGroup[];
}

interface GroupResponse {
  group: PublicUserGroup;
}

export function AdminGroupsClient() {
  const [groups, setGroups] = useState<PublicUserGroup[]>([]);
  const [newName, setNewName] = useState("");
  const [newQuota, setNewQuota] = useState(100);
  const [loading, setLoading] = useState(false);
  /** 第一次读到之前，不能显示一排 0 */
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");

  const totals = useMemo(
    () =>
      groups.reduce(
        (acc, group) => ({
          groups: acc.groups + 1,
          members: acc.members + (group.memberCount ?? 0),
          activeMembers: acc.activeMembers + (group.activeMemberCount ?? 0),
          used: acc.used + (group.monthUsed ?? 0),
        }),
        { groups: 0, members: 0, activeMembers: 0, used: 0 },
      ),
    [groups],
  );

  async function loadGroups(): Promise<void> {
    setLoading(true);
    setError("");
    try {
      const payload = await apiJson<GroupsResponse>("/api/admin/groups");
      setGroups(payload.groups);
      setLoaded(true);
    } catch (caught) {
      setError(reportFailure(caught, "分组加载失败"));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadGroups();
  }, []);

  function updateGroupLocal(id: string, patch: Partial<PublicUserGroup>): void {
    setGroups((current) => current.map((group) => (group.id === id ? { ...group, ...patch } : group)));
  }

  async function saveGroup(group: PublicUserGroup): Promise<void> {
    setSaving(true);
    setMessage("");
    setError("");
    try {
      const payload = await apiJson<GroupResponse>(`/api/admin/groups/${group.id}`, {
        method: "PUT",
        body: JSON.stringify({
          name: group.name,
          monthlyQuota: group.monthlyQuota,
        }),
      });
      updateGroupLocal(group.id, payload.group);
      setMessage("分组策略已保存。");
      await loadGroups();
    } catch (caught) {
      setError(errorText(caught, "分组保存失败"));
    } finally {
      setSaving(false);
    }
  }

  async function createGroup(): Promise<void> {
    setSaving(true);
    setMessage("");
    setError("");
    try {
      await apiJson<GroupResponse>("/api/admin/groups", {
        method: "POST",
        body: JSON.stringify({
          name: newName,
          monthlyQuota: newQuota,
        }),
      });
      setNewName("");
      setNewQuota(100);
      setMessage("分组已创建。");
      await loadGroups();
    } catch (caught) {
      setError(errorText(caught, "分组创建失败"));
    } finally {
      setSaving(false);
    }
  }

  return (
    <AdminShell
      active="groups"
      title="分组与额度"
      description="把分组当作运营策略管理：成员数、可用成员、每月额度以积分计（100 积分 = ¥1），每个成员单独享有。"
      actions={
        <button className="button" type="button" onClick={loadGroups} disabled={loading}>
          <RefreshCw size={16} aria-hidden="true" />
          {loading ? "刷新中" : "刷新"}
        </button>
      }
    >
      {error ? <div className="toast-line error">{error}</div> : null}
      {message ? <div className="toast-line">{message}</div> : null}

      <section className="admin-metric-strip" aria-label="分组概览">
        <Metric label="分组数" value={loaded ? totals.groups : "—"} />
        <Metric label="成员数" value={loaded ? totals.members : "—"} />
        <Metric label="可用成员" value={loaded ? totals.activeMembers : "—"} tone={totals.activeMembers > 0 ? "success" : undefined} />
        <Metric label="本月已用额度（积分）" value={loaded ? totals.used : "—"} />
      </section>

      <section className="panel admin-ops-panel">
        <FitTable>
          <table className="admin-data-table cards editable">
            <thead>
              <tr>
                <th className="cell-sticky wide">分组</th>
                <th>成员</th>
                <th>本月已用额度</th>
                <th>每人每月额度（积分）</th>
                <th>创建时间</th>
                <th className="cell-sticky-end">操作</th>
              </tr>
            </thead>
            <tbody>
              {groups.map((group) => (
                <tr key={group.id}>
                  <td className="cell-sticky wide">
                    <WrapInput className="table-input strong" aria-label="分组名称" value={group.name} onChange={(name) => updateGroupLocal(group.id, { name })} />
                  </td>
                  <td data-label="成员">
                    <div className="table-stack">
                      <strong>{group.activeMemberCount ?? 0}/{group.memberCount ?? 0}</strong>
                      <small>可用 / 全部</small>
                    </div>
                  </td>
                  <td data-label="本月已用额度">
                    <strong>{group.monthUsed ?? 0}</strong>
                  </td>
                  <td data-label="每人每月额度（积分）">
                    <input className="table-input" type="number" min={0} value={group.monthlyQuota} onChange={(event) => updateGroupLocal(group.id, { monthlyQuota: Number(event.target.value) })} />
                  </td>
                  <td data-label="创建时间">{new Date(group.createdAt).toLocaleDateString("zh-CN")}</td>
                  <td className="cell-sticky-end">
                    <button className="button" type="button" onClick={() => saveGroup(group)} disabled={saving}>
                      <Save size={16} aria-hidden="true" />
                      保存策略
                    </button>
                  </td>
                </tr>
              ))}
              <tr className="admin-create-row">
                <td className="cell-sticky wide">
                  <input value={newName} onChange={(event) => setNewName(event.target.value)} placeholder="新分组名称" />
                </td>
                <td colSpan={2} className="cell-extra">
                  <span className="badge">
                    <Users size={13} aria-hidden="true" />
                    新分组
                  </span>
                </td>
                <td data-label="每人每月额度（积分）">
                  <input type="number" min={0} aria-label="新分组的每月额度" value={newQuota} onChange={(event) => setNewQuota(Number(event.target.value))} />
                </td>
                <td className="cell-extra" />
                <td className="cell-sticky-end">
                  <button className="button primary" type="button" onClick={createGroup} disabled={saving || !newName.trim()}>
                    <ShieldCheck size={16} aria-hidden="true" />
                    创建分组
                  </button>
                </td>
              </tr>
            </tbody>
          </table>
          {!loaded && (loading || !error) ? <ListLoading /> : null}
        </FitTable>
      </section>
    </AdminShell>
  );
}

function Metric({ label, value, tone }: { label: string; value: number | string; tone?: string }) {
  return (
    <div>
      <span>{label}</span>
      <strong data-tone={tone}>{value}</strong>
    </div>
  );
}
