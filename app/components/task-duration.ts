/** 任务用时的计算和写法，各处共用 */

export interface TaskTimes {
  createdAt: string;
  startedAt: string | null;
  completedAt: string | null;
}

const queueNoticeMs = 3_000;

function secondsText(seconds: number): string {
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${hours > 0 ? `${hours} 小时 ` : ""}${hours > 0 || minutes > 0 ? `${minutes} 分 ` : ""}${seconds % 60} 秒`;
}

/** 8.4 秒、23 秒、1 分 12 秒、1 小时 2 分 5 秒。不足 10 秒保留一位小数 */
export function formatDuration(ms: number): string {
  const tenths = Math.max(1, Math.round(ms / 100)); // 极短的也不写成 0 秒
  return tenths < 100 ? `${(tenths / 10).toFixed(1)} 秒` : secondsText(Math.round(ms / 1000));
}

/** 只数整秒：正在走动的计时和排队时间 */
export function formatWholeSeconds(ms: number): string {
  return secondsText(Math.max(0, Math.floor(ms / 1000)));
}

/** 从提交到结束等了多久；没有结束时间或时间不合理时为 null */
export function taskDuration(task: TaskTimes): { total: number; queued: number | null } | null {
  const created = Date.parse(task.createdAt);
  const completed = task.completedAt === null ? NaN : Date.parse(task.completedAt);
  const total = completed - created;
  if (!(total > 0)) {
    return null;
  }
  const queued = task.startedAt === null ? NaN : Date.parse(task.startedAt) - created;
  return { total, queued: queued >= 0 && queued <= total ? queued : null };
}

/** 用时 23 秒（其中排队 5 秒）。没有可显示的用时时为 null */
export function taskDurationText(task: TaskTimes): string | null {
  const duration = taskDuration(task);
  if (!duration) {
    return null;
  }
  const { queued, total } = duration;
  return `用时 ${formatDuration(total)}${queued !== null && queued >= queueNoticeMs ? `（其中排队 ${formatWholeSeconds(queued)}）` : ""}`;
}
