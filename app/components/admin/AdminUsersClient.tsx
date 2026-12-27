"use client";

import { FormEvent, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import {
  Ban,
  Coins,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  RefreshCw,
  Save,
  Search,
  Trash2,
  UserCheck,
  UserPlus,
  UserX,
  X,
} from "lucide-react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import clsx from "clsx";
import type { AdminUserListSummary, AdminUserPagination, PublicUser, PublicUserGroup } from "@/lib/types";
import { useAccount } from "@/components/account-context";
import { apiJson, isUncertain } from "@/components/client-api";
import { usePasswordConfirm } from "@/components/password-confirm";
import { reportFailure } from "@/components/session";
import { PhoneSheet } from "@/components/ui/PhoneSheet";
import { SelectMenu } from "@/components/ui/SelectMenu";
import { WrapInput } from "@/components/ui/WrapInput";
import { FitTable } from "@/components/ui/FitTable";
import { AreaIcon } from "@/components/tone";
import { AdminShell } from "./AdminShell";
import { ListLoading } from "@/components/admin/TabbedAdmin";
import { keepDraft, orderNoIn, updateMany, userPatch } from "./user-changes";
import type { UserPatch } from "./user-changes";

interface GroupsResponse {
  groups: PublicUserGroup[];
}

interface UsersResponse {
  users: PublicUser[];
  pagination: AdminUserPagination;
  summary: AdminUserListSummary;
}

interface UserResponse {
  user: PublicUser;
}

const emptySummary: AdminUserListSummary = { total: 0, active: 0, disabled: 0, admin: 0, member: 0 };
const emptyPagination: AdminUserPagination = { page: 1, pageSize: 50, total: 0, totalPages: 1 };
/** 提升、降级、启用、禁用、删除管理员之前要说明的 */
const adminChangeNote =
  "被禁用、提升或降级的账号会立即退出所有登录；重新启用或刚成为管理员的账号，24 小时内不能修改收款账户，也不能禁用、降级、删除其他管理员。" +
  "禁用、降级、删除管理员时，由该账号创建的卡密接口密钥会一起停用，恢复账号后要逐个启用。";
const namesOf = (users: PublicUser[]): string => users.map((user) => user.name).join("、");

export function AdminUsersClient() {
  const [groups, setGroups] = useState<PublicUserGroup[]>([]);
  const { creditUnit, user: self } = useAccount();
  const { confirm, dialog: passwordDialog, withPrompt } = usePasswordConfirm();
  const [users, setUsers] = useState<PublicUser[]>([]);
  /** 服务端现在的内容。列表里的输入框和角色下拉框一改动就写进 users，提交时与它比较，只提交改过的 */
  const [savedUsers, setSavedUsers] = useState<ReadonlyMap<string, PublicUser>>(new Map());
  const [pagination, setPagination] = useState<AdminUserPagination>(emptyPagination);
  const [summary, setSummary] = useState<AdminUserListSummary>(emptySummary);
  const linkedQuery = useSearchParams().get("q") ?? ""; // 例如从充值订单页来调整余额
  const [query, setQuery] = useState(linkedQuery);
  const [submittedQuery, setSubmittedQuery] = useState(linkedQuery);
  const [status, setStatus] = useState<"all" | PublicUser["status"]>("all");
  const [role, setRole] = useState<"all" | PublicUser["role"]>("all");
  const [groupId, setGroupId] = useState("all");
  const [sort, setSort] = useState("createdAt");
  const [direction, setDirection] = useState<"asc" | "desc">("desc");
  const [pageSize, setPageSize] = useState(50);
  const [loading, setLoading] = useState(false);
  /** 第一次读到之前，不能显示“没有匹配账号”和一排 0 */
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState<ReactNode>("");
  const [error, setError] = useState("");
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [creditUser, setCreditUser] = useState<PublicUser | null>(null);
  const [creditAmount, setCreditAmount] = useState("");
  const [creditNote, setCreditNote] = useState("");
  /** 正在调整余额的用户有几笔没有到账的充值订单 */
  const [unpaidOrders, setUnpaidOrders] = useState(0);
  /** 提交后没有收到结果，可能已经加上了：这个接口不会去重，再点一次就是两份 */
  const [creditsLost, setCreditsLost] = useState(false);
  const [showCreate, setShowCreate] = useState(false);
  const [batchGroupId, setBatchGroupId] = useState("");
  const [batchQuota, setBatchQuota] = useState(1000);
  const [newUser, setNewUser] = useState({
    name: "",
    email: "",
    password: "",
    role: "member" as PublicUser["role"],
    groupId: "",
    monthlyQuota: null as number | null,
  });

  const selectedUsers = useMemo(() => users.filter((user) => selectedIds.has(user.id)), [selectedIds, users]);
  const allPageSelected = users.length > 0 && users.every((user) => selectedIds.has(user.id));

  async function loadGroups(): Promise<void> {
    const payload = await apiJson<GroupsResponse>("/api/admin/groups");
    setGroups(payload.groups);
    setBatchGroupId((current) => current || payload.groups[0]?.id || "");
    setNewUser((current) => ({ ...current, groupId: current.groupId || payload.groups[0]?.id || "" }));
  }

  function listQuery(page: number): string {
    const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize), sort, direction });
    if (submittedQuery.trim()) params.set("q", submittedQuery.trim());
    if (status !== "all") params.set("status", status);
    if (role !== "all") params.set("role", role);
    if (groupId !== "all") params.set("groupId", groupId);
    return params.toString();
  }

  async function loadUsers(nextPage = pagination.page): Promise<void> {
    setLoading(true);
    setError("");
    try {
      const payload = await apiJson<UsersResponse>(`/api/admin/users?${listQuery(nextPage)}`);
      setUsers(payload.users);
      setSavedUsers(new Map(payload.users.map((user) => [user.id, user])));
      setPagination(payload.pagination);
      setSummary(payload.summary);
      setLoaded(true);
      setSelectedIds(new Set());
    } catch (caught) {
      setError(reportFailure(caught, "账号没有加载出来"));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadGroups().catch((caught: unknown) => setError(reportFailure(caught, "分组没有加载出来")));
  }, []);

  useEffect(() => {
    void loadUsers(1);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status, role, groupId, sort, direction, pageSize, submittedQuery]);

  function submitSearch(event: FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    setSubmittedQuery(query);
  }

  function updateUserLocal(id: string, patch: Partial<PublicUser>): void {
    setUsers((current) => current.map((user) => (user.id === id ? { ...user, ...patch } : user)));
  }

  /** 提交一个账号的部分字段。涉及管理员时由服务端要求输入密码；取消时返回 false */
  async function submitUser(user: PublicUser, patch: UserPatch, title: string): Promise<boolean> {
    const done = await confirm({ title, description: adminChangeNote }, (currentPassword) =>
      apiJson<UserResponse>(`/api/admin/users/${user.id}`, { method: "PUT", body: JSON.stringify({ ...patch, currentPassword }) }),
    );
    if (!done) {
      return false;
    }
    const saved = done.value.user;
    setUsers((current) => current.map((draft) => (draft.id === user.id ? keepDraft(savedUsers.get(user.id) ?? saved, draft, saved, patch) : draft)));
    setSavedUsers((current) => new Map(current).set(user.id, saved));
    return true;
  }

  /** 重新读取这一页，保留还没有保存的修改和勾选。不知道做成了没有时，列表要显示服务端现在的内容，删掉了的也要消失 */
  async function rereadUsers(): Promise<void> {
    const latest = await apiJson<UsersResponse>(`/api/admin/users?${listQuery(pagination.page)}`);
    setUsers((current) => {
      const drafts = new Map(current.map((draft) => [draft.id, draft]));
      return latest.users.map((user) => {
        const [before, draft] = [savedUsers.get(user.id), drafts.get(user.id)];
        return before && draft ? keepDraft(before, draft, user, {}) : user;
      });
    });
    setSavedUsers(new Map(latest.users.map((user) => [user.id, user])));
    setPagination(latest.pagination);
    setSummary(latest.summary);
  }

  async function perform(failure: string, run: () => Promise<ReactNode>, uncertain = "没有收到结果，可能已经做了。列表已经重新读取，请看现在的内容。"): Promise<void> {
    setSaving(true);
    setMessage("");
    setError("");
    try {
      setMessage(await run());
    } catch (caught) {
      setError(reportFailure(caught, failure, uncertain));
      if (isUncertain(caught)) {
        await rereadUsers().catch(() => undefined);
      }
    } finally {
      setSaving(false);
    }
  }

  async function saveUser(user: PublicUser): Promise<void> {
    const saved = savedUsers.get(user.id);
    const patch = saved ? userPatch(saved, user) : {};
    if (Object.keys(patch).length === 0) {
      setError("");
      setMessage(`“${user.name}”没有改动，不用保存。`);
      return;
    }
    if (patch.role && !window.confirm(`确定把「${user.name}」${patch.role === "admin" ? "提升为管理员" : "改为普通成员"}吗？${adminChangeNote}`)) {
      return;
    }
    await perform("账号没有保存成功", async () => ((await submitUser(user, patch, `保存“${user.name}”`)) ? "账号已保存。" : "没有保存，修改还留在列表里。"));
  }

  async function setUserStatus(user: PublicUser, nextStatus: PublicUser["status"]): Promise<void> {
    const isAdmin = savedUsers.get(user.id)?.role === "admin"; // 只影响提示，要不要密码由服务端判断
    const label = nextStatus === "disabled" ? "禁用" : "启用";
    const question = `确定${label}账号「${user.name}」吗？${isAdmin ? adminChangeNote : nextStatus === "disabled" ? "这个账号会立即退出所有登录。" : ""}`;
    if ((nextStatus === "disabled" || isAdmin) && !window.confirm(question)) {
      return;
    }
    await perform(`账号没有${label}成功`, async () => ((await submitUser(user, { status: nextStatus }, `${label}“${user.name}”`)) ? `账号已${label}。` : `没有${label}。`));
  }

  async function deleteUserAccount(user: PublicUser): Promise<void> {
    if (!window.confirm(`确定删除账号「${user.name}」吗？历史图片会保留为已删除用户记录。`)) {
      return;
    }
    await perform("账号没有删除成功", async () => {
      const done = await confirm({ title: `删除“${user.name}”`, action: "删除账号", description: "这是一个管理员账号，删除后不能恢复，由它创建的卡密接口密钥会一起停用。" }, (currentPassword) =>
        apiJson(`/api/admin/users/${user.id}`, { method: "DELETE", ...(currentPassword === undefined ? {} : { body: JSON.stringify({ currentPassword }) }) }),
      );
      if (!done) {
        return "没有删除。";
      }
      await loadUsers(pagination.page);
      return "账号已删除。";
    });
  }

  function openCreate(): void {
    setNewUser({ name: "", email: "", password: "", role: "member", groupId: groups[0]?.id || "", monthlyQuota: null });
    setError("");
    setShowCreate(true);
  }

  async function createUser(): Promise<void> {
    await perform("账号没有创建成功", async () => {
      const done = await confirm({ title: `新建管理员“${newUser.name}”`, action: "创建管理员", description: `管理员可以查看所有用户和订单。${adminChangeNote}` }, (currentPassword) =>
        apiJson<UserResponse>("/api/admin/users", { method: "POST", body: JSON.stringify({ ...newUser, currentPassword }) }),
      );
      if (!done) {
        return "没有创建，填写的内容还留在窗口里。";
      }
      setShowCreate(false);
      await loadUsers(1);
      return "账号已创建。";
    }, "没有收到结果，可能已经创建。请关闭这个窗口，搜索这个邮箱看看，不要直接再点。");
  }

  /** 打开“调整余额”时看看有没有没到账的充值：补错地方会重复到账 */
  function openCredits(user: PublicUser): void {
    setCreditUser(user);
    setCreditAmount(""); // 上一个人的数量和备注不能留给下一个人
    setCreditNote("");
    setCreditsLost(false);
    setUnpaidOrders(0);
    setError("");
    apiJson<{ total: number }>(`/api/admin/recharge/orders?userId=${encodeURIComponent(user.id)}&status=unpaid&page=1&pageSize=1`)
      .then(({ total }) => setUnpaidOrders(total))
      .catch(() => undefined); // 只是提醒
  }

  async function adjustCredits(): Promise<void> {
    if (!creditUser || creditsLost) return;
    await perform("余额没有调整成功", async () => {
      const { funds } = await apiJson<{ funds: { balance: number } }>(`/api/admin/users/${creditUser.id}/credits`, {
        method: "POST",
        body: JSON.stringify({ amount: Number(creditAmount), note: creditNote }),
      }).catch((caught: unknown) => {
        setCreditsLost(isUncertain(caught));
        throw caught;
      });
      updateUserLocal(creditUser.id, { creditBalance: funds.balance });
      const orderNo = orderNoIn(creditNote);
      const text = `已更新 ${creditUser.name} 的余额：${funds.balance} ${creditUnit}。`;
      setCreditUser(null);
      setCreditAmount("");
      setCreditNote("");
      return orderNo ? <>{text}<Link href={`/admin/recharge?q=${orderNo}`}>去标记这笔订单</Link></> : text;
    }, "没有收到结果，可能已经调整。请先看这位用户的流水，不要直接再点。");
  }

  function toggleSelected(id: string): void {
    setSelectedIds((current) => {
      const next = new Set(current);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  function togglePageSelection(): void {
    setSelectedIds((current) => {
      if (allPageSelected) {
        return new Set([...current].filter((id) => !users.some((user) => user.id === id)));
      }
      const next = new Set(current);
      users.forEach((user) => next.add(user.id));
      return next;
    });
  }

  /** 只提交这一项，不带整行：别的列可能有误改、还没有保存的内容 */
  async function batchUpdate(patch: UserPatch, label: string): Promise<void> {
    if (selectedUsers.length === 0) return;
    const note = patch.status === "disabled" ? "被禁用的账号会立即退出所有登录。" : "";
    if (!window.confirm(`确定对 ${selectedUsers.length} 个账号执行「${label}」吗？${note}`)) return;
    setSaving(true);
    setMessage("");
    setError("");
    const { done, failed, skipped, stoppedBy } = await withPrompt({ title: `${label}管理员`, action: `确认${label}` }, (ask) =>
      updateMany(
        selectedUsers,
        (user, currentPassword) => apiJson<UserResponse>(`/api/admin/users/${user.id}`, { method: "PUT", body: JSON.stringify({ ...patch, currentPassword }) }),
        (count) => ask("", `选中的账号里有 ${count} 个管理员。${adminChangeNote}`),
      ),
    );
    await loadUsers(pagination.page); // 不论成败都以服务端为准
    if (done.length > 0) {
      setMessage(`已${label} ${done.length} 个：${namesOf(done)}。`);
    }
    const problems = [
      stoppedBy ? `${reportFailure(stoppedBy, `批量${label}中途停下`)}，后面的没有再提交` : "",
      ...failed.map(({ user, caught }) => (isUncertain(caught) ? `“${user.name}”没有收到结果，请看列表里现在的内容` : `“${user.name}”没有成功：${reportFailure(caught, `没有${label}`)}`)),
      skipped.length > 0 ? `没有处理 ${skipped.length} 个：${namesOf(skipped)}` : "",
    ].filter(Boolean);
    if (problems.length > 0) {
      setError(`${problems.join("。")}。`);
    }
    setSaving(false);
  }

  const groupOptions = groups.map((group) => ({ value: group.id, label: group.name }));

  return (
    <AdminShell
      active="users"
      title="账号管理"
      description="为几百到几万个用户准备的分页、筛选、批量运营工作台。"
      actions={
        <>
          <button className="button" type="button" onClick={() => loadUsers(pagination.page)} disabled={loading}>
            <RefreshCw size={16} aria-hidden="true" />
            {loading ? "刷新中" : "刷新"}
          </button>
          <button className="button primary" type="button" onClick={openCreate}>
            <UserPlus size={16} aria-hidden="true" />
            新增账号
          </button>
        </>
      }
    >
      {error ? <div className="toast-line error" role="alert">{error}</div> : null}
      {message ? <div className="toast-line" role="status">{message}</div> : null}

      <section className="admin-metric-strip" aria-label="账号概览">
        <Metric label="全部账号" value={loaded ? summary.total : "—"} />
        <Metric label="可用账号" value={loaded ? summary.active : "—"} tone={summary.active > 0 ? "success" : undefined} />
        <Metric label="已禁用" value={loaded ? summary.disabled : "—"} tone={summary.disabled > 0 ? "danger" : undefined} />
        <Metric label="管理员" value={loaded ? summary.admin : "—"} />
        <Metric label="普通成员" value={loaded ? summary.member : "—"} />
      </section>

      <section className="panel admin-ops-panel">
        <form className="admin-filter-bar" onSubmit={submitSearch}>
          <div className="admin-search-field">
            <Search size={16} aria-hidden="true" />
            <input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="搜索名称、邮箱或分组" />
          </div>
          <PhoneSheet label="筛选和排序" summary={[status, role, groupId].some((value) => value !== "all") ? "已设置" : "全部"}>
          <select value={status} onChange={(event) => setStatus(event.target.value as typeof status)}>
            <option value="all">全部状态</option>
            <option value="active">可用账号</option>
            <option value="disabled">已禁用</option>
          </select>
          <select value={role} onChange={(event) => setRole(event.target.value as typeof role)}>
            <option value="all">全部角色</option>
            <option value="admin">管理员</option>
            <option value="member">成员</option>
          </select>
          <SelectMenu
            aria-label="分组"
            value={groupId}
            options={[{ value: "all", label: "全部分组" }, { value: "__none", label: "无分组" }, ...groupOptions]}
            onChange={setGroupId}
          />
          <select value={`${sort}:${direction}`} onChange={(event) => {
            const [nextSort, nextDirection] = event.target.value.split(":");
            setSort(nextSort);
            setDirection(nextDirection === "asc" ? "asc" : "desc");
          }}>
            <option value="createdAt:desc">注册时间倒序</option>
            <option value="createdAt:asc">注册时间正序</option>
            <option value="updatedAt:desc">最近更新</option>
            <option value="name:asc">名称 A-Z</option>
            <option value="email:asc">邮箱 A-Z</option>
          </select>
          </PhoneSheet>
          <button className="button primary" type="submit">
            <Search size={16} aria-hidden="true" />
            查询
          </button>
        </form>

        {selectedUsers.length > 0 ? (
          <div className="admin-bulk-bar">
            <span className="badge">{selectedUsers.length} 个账号已选中</span>
            <PhoneSheet label="批量操作">
            <button className="button" type="button" onClick={() => batchUpdate({ status: "active" }, "启用")} disabled={saving}>
              <UserCheck size={16} aria-hidden="true" />
              批量启用
            </button>
            <button className="button" type="button" onClick={() => batchUpdate({ status: "disabled" }, "禁用")} disabled={saving}>
              <UserX size={16} aria-hidden="true" />
              批量禁用
            </button>
            <SelectMenu aria-label="目标分组" value={batchGroupId} options={groupOptions} onChange={setBatchGroupId} />
            <button className="button" type="button" onClick={() => batchUpdate({ groupId: batchGroupId }, "移动分组")} disabled={saving || !batchGroupId}>
              移动分组
            </button>
            <input type="number" min={0} aria-label={`每月额度（${creditUnit}）`} value={batchQuota} onChange={(event) => setBatchQuota(Number(event.target.value))} />
            <button className="button" type="button" onClick={() => batchUpdate({ monthlyQuota: batchQuota }, "设置额度")} disabled={saving}>
              设置额度
            </button>
            </PhoneSheet>
          </div>
        ) : null}

        <label className="model-sync-item phone-select-all">
          <input type="checkbox" checked={allPageSelected} onChange={togglePageSelection} />
          全选本页账号
        </label>
        <FitTable>
          <table className="admin-data-table cards editable">
            <thead>
              <tr>
                <th className="cell-sticky wide">
                  <label>
                    <input type="checkbox" checked={allPageSelected} onChange={togglePageSelection} aria-label="选择当前页账号" />
                    用户
                  </label>
                </th>
                <th>角色 / 状态</th>
                <th>分组</th>
                <th>每月额度 / 余额（{creditUnit}）</th>
                <th>注册 / 更新时间</th>
                <th className="cell-sticky-end">操作</th>
              </tr>
            </thead>
            <tbody>
              {users.map((user) => {
                const isSelf = self?.id === user.id;
                return (
                  <tr key={user.id} className={clsx(user.status === "disabled" && "is-muted")}>
                    <td className="cell-sticky wide">
                      <div className="admin-user-cell">
                        <input type="checkbox" checked={selectedIds.has(user.id)} onChange={() => toggleSelected(user.id)} aria-label={`选择 ${user.name}`} />
                        <span className="admin-user-avatar" aria-hidden="true">{user.name.slice(0, 1).toUpperCase()}</span>
                        <div>
                          <WrapInput className="table-input strong" aria-label="名称" value={user.name} onChange={(name) => updateUserLocal(user.id, { name })} />
                          {/* 放不下时先在 @ 后面换行 */}
                          <small>{user.email.split("@")[0]}@<wbr />{user.email.split("@").slice(1).join("@")}</small>
                          {isSelf ? <span className="badge success">当前账号</span> : null}
                        </div>
                      </div>
                    </td>
                    <td data-label="角色 / 状态">
                      <div className="table-stack">
                        <select className="table-select" value={user.role} disabled={isSelf} onChange={(event) => updateUserLocal(user.id, { role: event.target.value as PublicUser["role"] })}>
                          <option value="member">成员</option>
                          <option value="admin">管理员</option>
                        </select>
                        <span className={clsx("badge", user.status === "active" ? "success" : "danger")}>
                          {user.status === "active" ? <CheckCircle2 size={13} aria-hidden="true" /> : <Ban size={13} aria-hidden="true" />}
                          {user.status === "active" ? "可用" : "已禁用"}
                        </span>
                      </div>
                    </td>
                    <td data-label="分组">
                      <SelectMenu
                        aria-label={`${user.name} 的分组`}
                        value={user.groupId ?? ""}
                        options={[{ value: "", label: "无分组" }, ...groupOptions]}
                        onChange={(value) => updateUserLocal(user.id, { groupId: value || null })}
                      />
                    </td>
                    <td data-label="每月额度 / 余额">
                      <div className="quota-cell">
                        <strong>{user.monthUsed}/{user.monthlyQuota ?? "不限"}</strong>
                        <small>余额 {user.creditBalance}</small>
                        <input
                          className="table-input"
                          type="number"
                          min={0}
                          aria-label={`${user.name} 的单独额度`}
                          title="留空表示跟随分组额度"
                          placeholder="跟随分组"
                          value={user.quotaOverride ?? ""}
                          onChange={(event) =>
                            updateUserLocal(user.id, { quotaOverride: event.target.value === "" ? null : Number(event.target.value) })
                          }
                        />
                      </div>
                    </td>
                    <td data-label="注册 / 更新时间">
                      <div className="table-stack">
                        <span>{new Date(user.createdAt).toLocaleDateString("zh-CN")}</span>
                        <small>{new Date(user.updatedAt).toLocaleDateString("zh-CN")}</small>
                      </div>
                    </td>
                    <td className="cell-sticky-end">
                      <div className="table-actions">
                        <button className="icon-button" type="button" onClick={() => openCredits(user)} disabled={saving} title="调整余额" aria-label={`调整 ${user.name} 的余额`}>
                          <Coins size={16} aria-hidden="true" />
                          <span className="action-label">调整余额</span>
                        </button>
                        <button className="icon-button" type="button" onClick={() => saveUser(user)} disabled={saving} title="保存">
                          <Save size={16} aria-hidden="true" />
                          <span className="action-label">保存</span>
                        </button>
                        <button className="icon-button" type="button" onClick={() => setUserStatus(user, user.status === "active" ? "disabled" : "active")} disabled={saving || isSelf} title={user.status === "active" ? "禁用" : "启用"}>
                          {user.status === "active" ? <UserX size={16} aria-hidden="true" /> : <UserCheck size={16} aria-hidden="true" />}
                          <span className="action-label">{user.status === "active" ? "禁用" : "启用"}</span>
                        </button>
                        <button className="icon-button danger" type="button" onClick={() => deleteUserAccount(user)} disabled={saving || isSelf} title="删除">
                          <Trash2 size={16} aria-hidden="true" />
                          <span className="action-label">删除</span>
                        </button>
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          {!loaded && (loading || !error) ? <ListLoading /> : null}
          {loaded && users.length === 0 ? <div className="empty-state">没有匹配账号</div> : null}
        </FitTable>

        {loaded ? <div className="admin-pagination">
          <span>共 {pagination.total} 个账号，第 {pagination.page} / {pagination.totalPages} 页</span>
          <select value={pageSize} onChange={(event) => setPageSize(Number(event.target.value))}>
            <option value={20}>20 / 页</option>
            <option value={50}>50 / 页</option>
            <option value={100}>100 / 页</option>
          </select>
          <button className="button" type="button" onClick={() => loadUsers(pagination.page - 1)} disabled={loading || pagination.page <= 1}>
            <ChevronLeft size={16} aria-hidden="true" />
            上一页
          </button>
          <button className="button" type="button" onClick={() => loadUsers(pagination.page + 1)} disabled={loading || pagination.page >= pagination.totalPages}>
            下一页
            <ChevronRight size={16} aria-hidden="true" />
          </button>
        </div> : null}
      </section>

      {creditUser ? (
        <div className="admin-modal-backdrop" role="presentation">
          <section className="admin-modal" role="dialog" aria-modal="true" aria-labelledby="creditTitle">
            <div className="panel-header">
              <div>
                <h2 id="creditTitle"><AreaIcon area="credits" />调整余额：{creditUser.name}</h2>
                <p>{creditsLost ? "余额可能已经变了，以流水为准。" : `当前余额 ${creditUser.creditBalance} ${creditUnit}，不过期，在每月额度用完后使用。`}<Link href={`/admin/credits?userId=${creditUser.id}`}>查看流水</Link></p>
              </div>
              <button className="icon-button" type="button" onClick={() => setCreditUser(null)} aria-label="关闭">
                <X size={16} aria-hidden="true" />
              </button>
            </div>
            <div className="panel-body admin-modal-grid">
              <div className="action-message warning full-row">
                用户自助充值没有到账时，请到充值订单里“重新核对”或“线下核实入账”，不要在这里补，否则之后会重复到账。
                {unpaidOrders > 0 ? <p><strong>这位用户有未到账的订单。</strong><Link href={`/admin/recharge?userId=${creditUser.id}&status=unpaid`}>查看这 {unpaidOrders} 笔订单</Link></p> : null}
              </div>
              <label>
                数量（{creditUnit}，负数为扣减）
                <input type="number" step={1} value={creditAmount} onChange={(event) => setCreditAmount(event.target.value)} placeholder="例如 1000 = ¥10" />
              </label>
              <label>
                备注
                <input value={creditNote} maxLength={200} onChange={(event) => setCreditNote(event.target.value)} placeholder="例如：活动赠送" />
                <span className="field-hint">与充值订单有关时，请写上订单号，一条备注只写一个。</span>
              </label>
              {error ? (
                <div className="action-message error full-row" role="alert">
                  {error}
                  {creditsLost ? <p><Link href={`/admin/credits?userId=${creditUser.id}`}>查看这位用户的流水</Link></p> : null}
                </div>
              ) : null}
              <button className="button primary admin-modal-submit" type="button" onClick={() => void adjustCredits()} disabled={saving || creditsLost || !Number(creditAmount) || !creditNote.trim()}>
                <Coins size={16} aria-hidden="true" />
                {Number(creditAmount) < 0 ? "扣减" : "增加"}
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {showCreate ? (
        <div className="admin-modal-backdrop" role="presentation">
          <section className="admin-modal" role="dialog" aria-modal="true" aria-labelledby="createUserTitle">
            <div className="panel-header">
              <div>
                <h2 id="createUserTitle"><AreaIcon area="users" />新增账号</h2>
              </div>
              <button className="icon-button" type="button" onClick={() => setShowCreate(false)} aria-label="关闭">
                <X size={16} aria-hidden="true" />
              </button>
            </div>
            <div className="panel-body admin-modal-grid">
              <label>
                名称
                <input autoFocus value={newUser.name} onChange={(event) => setNewUser((current) => ({ ...current, name: event.target.value }))} placeholder="成员名称" />
              </label>
              <label>
                邮箱
                <input type="email" value={newUser.email} onChange={(event) => setNewUser((current) => ({ ...current, email: event.target.value }))} placeholder="name@example.com" />
              </label>
              <label>
                初始密码
                <input type="password" value={newUser.password} onChange={(event) => setNewUser((current) => ({ ...current, password: event.target.value }))} placeholder="至少 8 位" autoComplete="new-password" />
              </label>
              <label>
                角色
                <select value={newUser.role} onChange={(event) => setNewUser((current) => ({ ...current, role: event.target.value as PublicUser["role"] }))}>
                  <option value="member">成员</option>
                  <option value="admin">管理员</option>
                </select>
              </label>
              <label htmlFor="newUserGroup">
                分组
                <SelectMenu
                  id="newUserGroup"
                  value={newUser.groupId}
                  options={[{ value: "", label: "无分组" }, ...groupOptions]}
                  onChange={(value) => setNewUser((current) => ({ ...current, groupId: value }))}
                />
              </label>
              <label>
                每月额度（{creditUnit}）
                <input type="number" min={0} placeholder="留空则跟随分组" value={newUser.monthlyQuota ?? ""} onChange={(event) => setNewUser((current) => ({ ...current, monthlyQuota: event.target.value === "" ? null : Number(event.target.value) }))} />
              </label>
              {error ? <span className="error-text full-row">{error}</span> : null}
              <button className="button primary admin-modal-submit" type="button" onClick={createUser} disabled={saving || !newUser.name.trim() || !newUser.email.trim() || newUser.password.length < 8}>
                <UserPlus size={16} aria-hidden="true" />
                创建账号
              </button>
            </div>
          </section>
        </div>
      ) : null}
      {passwordDialog}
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
