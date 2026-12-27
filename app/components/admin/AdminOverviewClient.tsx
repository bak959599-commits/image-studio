"use client";

import { useEffect, useState } from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import {
  Activity,
  AlertTriangle,
  BarChart3,
  Clock,
  DollarSign,
  Gauge,
  RefreshCw,
  TrendingUp,
  Users,
} from "lucide-react";
import clsx from "clsx";
import { formatYuan, markupLabel } from "@/lib/pricing";
import type { AdminStats, FinanceSummary } from "@/lib/types";
import { apiJson } from "@/components/client-api";
import { reportFailure } from "@/components/session";
import { ListLoading } from "@/components/admin/TabbedAdmin";
import { FitTable } from "@/components/ui/FitTable";
import { AreaIcon, ModelName } from "@/components/tone";
import { AdminShell } from "./AdminShell";

interface StatsResponse {
  stats: AdminStats;
}

const emptyFinance: FinanceSummary = { credits: 0, allowanceCredits: 0, balanceCredits: 0, upstreamCostUsd: 0, measuredTasks: 0, succeededTasks: 0, usageTasks: 0, cappedTasks: 0, shortfallCredits: 0 };

const emptyStats: AdminStats = {
  finance: { today: emptyFinance, week: emptyFinance, month: emptyFinance, models: [], usdCnyRate: 1 },
  today: { totalTasks: 0, succeededTasks: 0, failedTasks: 0, totalImages: 0, estimatedCost: 0 },
  week: { totalTasks: 0, succeededTasks: 0, failedTasks: 0, totalImages: 0, estimatedCost: 0 },
  popularTemplates: [],
  health: {
    provider: "sub2api",
    baseUrl: "未配置",
    imageModel: "未配置",
    imageConcurrency: 1,
    timeoutStreak: 0,
    autoDegradedAt: null,
    averageDurationSeconds: null,
    failureRate: 0,
    availabilityRate: 100,
    weekTimeoutTasks: 0,
  },
  topErrors: [],
  userSuccessRanking: [],
  groupUsage: [],
};

export function AdminOverviewClient() {
  const [stats, setStats] = useState<AdminStats>(emptyStats);
  const [loading, setLoading] = useState(true);
  /** 第一次读到之前，不能显示全是 0 的统计和“可用率 100%” */
  const [loaded, setLoaded] = useState(false);
  const [error, setError] = useState("");

  async function loadStats(): Promise<void> {
    setLoading(true);
    setError("");
    try {
      const payload = await apiJson<StatsResponse>("/api/admin/stats");
      setStats(payload.stats);
      setLoaded(true);
    } catch (caught) {
      setError(reportFailure(caught, "统计加载失败"));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void loadStats();
  }, []);

  return (
    <AdminShell
      active="overview"
      title="管理员后台"
      description="把系统健康、用户运营、模型稳定性和更新状态放在一个控制台里。"
      actions={
        <button className="button" type="button" onClick={loadStats} disabled={loading}>
          <RefreshCw size={16} aria-hidden="true" />
          {loading ? "刷新中" : "刷新"}
        </button>
      }
    >
      {error ? <div className="toast-line error">{error}</div> : null}

      {!loaded && loading ? <ListLoading /> : null}
      {loaded ? <section className="stats-grid">
        <StatCard label="今日生成次数" value={stats.today.totalTasks} icon={<BarChart3 size={18} />} />
        <StatCard label="本周生成次数" value={stats.week.totalTasks} icon={<TrendingUp size={18} />} />
        <StatCard label="成功 / 失败" value={<><b data-tone={stats.week.succeededTasks > 0 ? "success" : undefined}>{stats.week.succeededTasks}</b> / <b data-tone={stats.week.failedTasks > 0 ? "danger" : undefined}>{stats.week.failedTasks}</b></>} icon={<BarChart3 size={18} />} />
        <StatCard label="本周上游成本" value={`$${stats.finance.week.upstreamCostUsd.toFixed(2)}`} icon={<DollarSign size={18} />} />
        <StatCard tone={stats.health.failureRate > 20 ? "danger" : stats.health.failureRate > 0 ? "warning" : "success"} label="模型可用率" value={`${stats.health.availabilityRate}%`} icon={<Activity size={18} />} />
        <StatCard label="平均耗时" value={stats.health.averageDurationSeconds === null ? "暂无" : `${stats.health.averageDurationSeconds}s`} icon={<Clock size={18} />} />
        <StatCard tone={stats.health.weekTimeoutTasks > 0 ? "warning" : undefined} label="本周超时任务" value={stats.health.weekTimeoutTasks} icon={<AlertTriangle size={18} />} />
        <StatCard label="当前并发" value={stats.health.imageConcurrency} icon={<Gauge size={18} />} />
      </section> : null}

      <section className="admin-command-grid">
        <Link className="admin-command-card" data-area="users" href="/admin/users">
          <Users size={20} aria-hidden="true" />
          <strong>管理账号</strong>
          <span>分页、搜索、筛选、批量禁用和调整额度。</span>
        </Link>
        <Link className="admin-command-card" data-area="groups" href="/admin/groups">
          <Gauge size={20} aria-hidden="true" />
          <strong>调整分组策略</strong>
          <span>按分组控制额度、查看成员数和本月消耗。</span>
        </Link>
        <Link className="admin-command-card" data-area="models" href="/admin/models">
          <Activity size={20} aria-hidden="true" />
          <strong>检查模型稳定性</strong>
          <span>查看渠道、并发、OAuth 账号和失败状态。</span>
        </Link>
      </section>

      {loaded ? <section className="panel admin-ops-panel">
        <div className="panel-header">
          <div>
            <h2><AreaIcon area="credits" />积分收入与上游成本</h2>
            <p>收入按 100 积分 = ¥1 折算，包含赠送的月度额度；成本按汇率 {stats.finance.usdCnyRate} 折算。</p>
          </div>
        </div>
        <FitTable className="panel-body">
          <table className="admin-data-table cards">
            <thead>
              <tr><th className="cell-sticky">时间</th><th>消耗积分</th><th>其中额度 / 余额</th><th>折合收入</th><th>上游成本</th><th>差额</th><th>实际加价</th><th>真实成本数据</th></tr>
            </thead>
            <tbody>
              {([["今日", stats.finance.today], ["本周", stats.finance.week], ["本月", stats.finance.month]] as const).map(([label, item]) => {
                const costCredits = item.upstreamCostUsd * stats.finance.usdCnyRate * 100;
                return (
                  <tr key={label}>
                    <td className="cell-sticky cell-title">{label}</td>
                    <td data-label="消耗积分"><strong>{item.credits}</strong></td>
                    <td data-label="其中额度 / 余额">{item.allowanceCredits} / {item.balanceCredits}</td>
                    <td data-label="折合收入">{formatYuan(item.credits)}</td>
                    <td data-label="上游成本">${item.upstreamCostUsd.toFixed(3)} ≈ {formatYuan(costCredits)}</td>
                    <td data-label="差额" className={clsx("ledger-amount", item.credits >= costCredits ? "positive" : "negative")}>{formatYuan(item.credits - costCredits)}</td>
                    <td data-label="实际加价">{markupLabel(item.credits, item.upstreamCostUsd, stats.finance.usdCnyRate) ?? "—"}</td>
                    <td data-label="真实成本数据" className="cell-text">{item.measuredTasks}/{item.succeededTasks} 个任务，其余按单张成本估算</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </FitTable>
        {stats.finance.month.usageTasks > 0 ? (
          <p className={clsx("finance-note", stats.finance.month.cappedTasks > 0 && "error-text")}>
            {stats.finance.month.cappedTasks > 0
              ? `本月 ${stats.finance.month.usageTasks} 个按量计费任务中，有 ${stats.finance.month.cappedTasks} 个的实际成本超过预计，按预计收取，共少收 ${stats.finance.month.shortfallCredits} 积分。通常是参考图预估偏低，可在模型编辑里调高。`
              : `本月 ${stats.finance.month.usageTasks} 个按量计费任务，没有一个的实际成本超过预计。`}
          </p>
        ) : null}
        {stats.finance.models.length > 0 ? (
          <FitTable className="panel-body">
            <table className="admin-data-table cards">
              <thead><tr><th className="cell-sticky wide">本月各模型</th><th>任务</th><th>图片</th><th>积分</th><th>上游成本</th><th>实际加价</th><th>每张参考图输入 token</th></tr></thead>
              <tbody>
                {stats.finance.models.map((model) => (
                  <tr key={model.name}>
                    <td className="cell-sticky wide cell-title"><ModelName name={model.name} /></td><td data-label="任务">{model.tasks}</td><td data-label="图片">{model.images}</td><td data-label="积分">{model.credits}</td>
                    <td data-label="上游成本">${model.upstreamCostUsd.toFixed(3)}</td>
                    <td data-label="实际加价">{markupLabel(model.credits, model.upstreamCostUsd, stats.finance.usdCnyRate) ?? "—"}</td>
                    <td data-label="每张参考图输入 token">{model.tokensPerReference ?? "暂无"}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </FitTable>
        ) : null}
      </section> : null}

      {loaded ? <div className="admin-dashboard-grid">
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2><AreaIcon area="models" />模型健康</h2>
            </div>
            <span className={clsx("badge", stats.health.timeoutStreak > 0 ? "warning" : "success")}>
              连续超时 {stats.health.timeoutStreak}
            </span>
          </div>
          <div className="panel-body popular-list">
            <div className="popular-row">
              <strong>接口模式</strong>
              <span className="badge">{stats.health.provider === "openai_oauth" ? "内置 OAuth" : "API Key"}</span>
            </div>
            <div className="popular-row">
              <strong>Base URL</strong>
              <span>{stats.health.baseUrl}</span>
            </div>
            <div className="popular-row">
              <strong>模型</strong>
              <span>{stats.health.imageModel}</span>
            </div>
            <div className="popular-row">
              <strong>失败率</strong>
              <span className={clsx("badge", stats.health.failureRate > 20 ? "danger" : stats.health.failureRate > 0 ? "warning" : "success")}>
                {stats.health.failureRate}%
              </span>
            </div>
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2><AreaIcon area="users" />账号与分组消耗</h2>
            </div>
            <span className="badge">本周 / 本月</span>
          </div>
          <div className="panel-body popular-list">
            {stats.userSuccessRanking.length > 0 ? (
              stats.userSuccessRanking.map((user) => (
                <div className="popular-row" key={user.userId ?? "anonymous"}>
                  <strong>{user.name}</strong>
                  <span className="badge">{user.succeededTasks}/{user.totalTasks} · {user.successRate}%</span>
                </div>
              ))
            ) : (
              <div className="empty-state">
                <span>暂无账号生成数据</span>
              </div>
            )}
            {stats.groupUsage.map((group) => (
              <div className="popular-row" key={group.groupId ?? "ungrouped"}>
                <strong>{group.name}</strong>
                <span className="badge">{group.used}/{group.quota ?? "不限"}</span>
              </div>
            ))}
          </div>
        </section>
      </div> : null}
    </AdminShell>
  );
}

function StatCard({ label, value, icon, tone }: { label: string; value: ReactNode; icon: ReactNode; tone?: string }) {
  return (
    <div className="stat-card">
      <span>{icon}</span>
      <small>{label}</small>
      <strong data-tone={tone}>{value}</strong>
    </div>
  );
}
