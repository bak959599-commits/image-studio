// 逐个任务核对收费：上游成本、应收（成本 × 汇率 × 加价，进位到整数）、实收和差额。只读，不修改任何数据。
//
//   node --import tsx scripts/reconcile-usage.ts                      最近 7 天按量计费的任务
//   node --import tsx scripts/reconcile-usage.ts --since 2026-12-01   从某天（UTC）开始
//   node --import tsx scripts/reconcile-usage.ts --all                包括统一价、定价表和失败的任务
//   node --import tsx scripts/reconcile-usage.ts --csv > usage.csv    导出全部字段
//
// 在容器里执行：docker compose exec -u node app node --import tsx scripts/reconcile-usage.ts
// 从管道执行的脚本里调用时加 -T 并重定向标准输入（docker compose exec -T ... < /dev/null），否则它会读走后面的脚本。
// 末尾按 UTC 日期和模型汇总 token，可直接与 OpenAI 后台导出的用量对照。有无法解释的差额时退出码为 1。
import { listTaskAudit } from "../lib/db";
import { auditTask } from "../lib/reconcile";
import type { AuditResult, TaskAudit, TaskAuditRow } from "../lib/reconcile";

const labels: Record<AuditResult, string> = {
  matched: "一致",
  capped: "少收：实际成本超过预计，按预计收取",
  unknown_cost: "上游没有返回成本，按预计收取",
  relay: "由中转渠道完成，成本不可信，按预计收取",
  refunded: "失败或停止，已全额退回",
  fixed_price: "固定价格，不按成本结算",
  running: "尚未完成",
  mismatch: "异常：请排查",
};

type Item = TaskAuditRow & TaskAudit;

const columns: Array<[string, (item: Item) => string | number | null]> = [
  ["时间(UTC)", (item) => item.created_at.slice(0, 19).replace("T", " ")],
  ["任务", (item) => item.task_id],
  ["模型", (item) => item.model_name],
  ["渠道", (item) => item.channel_name],
  ["尺寸", (item) => item.requested_size],
  ["画质", (item) => item.quality],
  ["张数", (item) => item.images],
  ["参考图", (item) => item.reference_count],
  ["文字token", (item) => item.text_tokens_in],
  ["图片输入token", (item) => item.image_tokens_in],
  ["图片输出token", (item) => item.image_tokens_out],
  ["上游成本USD", (item) => (item.upstream_cost_usd === null ? null : Number(item.upstream_cost_usd.toFixed(6)))],
  ["预计", (item) => item.credits_quoted],
  ["应收", (item) => item.expected],
  ["实收", (item) => item.credits_charged],
  ["差额", (item) => item.difference],
  ["结果", (item) => labels[item.result]],
];

/** 以 = + - @ 开头的文字在表格软件里会被当成公式 */
function csvCell(value: string | number | null): string {
  const text = String(value ?? "");
  const safe = typeof value === "string" && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

function readOptions(): { since: string; all: boolean; csv: boolean } {
  const options = { since: new Date(Date.now() - 7 * 86_400_000).toISOString(), all: false, csv: false };
  const args = process.argv.slice(2);
  while (args.length > 0) {
    const name = args.shift();
    if (name === "--all" || name === "--csv") {
      options[name === "--all" ? "all" : "csv"] = true;
      continue;
    }
    const since = name === "--since" ? new Date(args.shift() ?? "") : null;
    if (!since || Number.isNaN(since.getTime())) {
      throw new Error("用法：reconcile-usage.ts [--since YYYY-MM-DD] [--all] [--csv]");
    }
    options.since = since.toISOString();
  }
  return options;
}

function printSummary(items: Item[]): void {
  const charged = items.filter((item) => item.expected !== null && item.status === "succeeded");
  const sum = (list: Item[], value: (item: Item) => number | null): number => list.reduce((total, item) => total + (value(item) ?? 0), 0);
  console.log(`\n共 ${items.length} 个任务：`);
  for (const [result, label] of Object.entries(labels)) {
    const count = items.filter((item) => item.result === result).length;
    if (count > 0) {
      console.log(`  ${count} 个 ${label}`);
    }
  }
  if (charged.length > 0) {
    const difference = sum(charged, (item) => item.difference);
    console.log(
      `有成本的 ${charged.length} 个任务：上游成本 $${sum(charged, (item) => item.upstream_cost_usd).toFixed(6)}，` +
        `应收 ${sum(charged, (item) => item.expected)}，实收 ${sum(charged, (item) => item.credits_charged)}，差额 ${difference}`,
    );
  }

  const days = new Map<string, Item[]>();
  for (const item of items.filter((candidate) => candidate.upstream_cost_usd !== null)) {
    const day = `${item.created_at.slice(0, 10)}  ${item.model_name}`;
    days.set(day, [...(days.get(day) ?? []), item]);
  }
  if (days.size > 0) {
    console.log("\n按 UTC 日期和模型汇总（与 OpenAI 用量对照）：");
    for (const [day, list] of days) {
      console.log(
        `  ${day}：${list.length} 个任务，文字输入 ${sum(list, (item) => item.text_tokens_in)}，图片输入 ${sum(list, (item) => item.image_tokens_in)}，` +
          `图片输出 ${sum(list, (item) => item.image_tokens_out)}，$${sum(list, (item) => item.upstream_cost_usd).toFixed(6)}`,
      );
    }
  }
}

function main(): void {
  const { all, csv, since } = readOptions();
  const items = listTaskAudit(since)
    .map((row) => ({ ...row, ...auditTask(row) }))
    .filter((item) => all || item.credits_per_usd !== null);
  if (csv) {
    console.log(`\uFEFF${[columns.map(([name]) => name), ...items.map((item) => columns.map(([, read]) => read(item)))].map((row) => row.map(csvCell).join(",")).join("\r\n")}`);
  } else {
    for (const item of items) {
      const cost = item.upstream_cost_usd === null ? "成本未知" : `$${item.upstream_cost_usd.toFixed(6)}`;
      const difference = item.difference === null ? "" : `，差额 ${item.difference}`;
      console.log(
        `${item.created_at.slice(0, 19).replace("T", " ")}  ${item.task_id}  ${item.model_name ?? "未知模型"}  ${item.requested_size ?? "-"} ${item.quality ?? "-"} ×${item.images}\n` +
          `    ${cost}，预计 ${item.credits_quoted ?? "-"}，应收 ${item.expected ?? "-"}，实收 ${item.credits_charged}${difference}：${labels[item.result]}`,
      );
    }
    printSummary(items);
  }
  process.exitCode = items.some((item) => item.result === "mismatch") ? 1 : 0;
}

try {
  main();
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 2;
}
