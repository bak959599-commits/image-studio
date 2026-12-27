/**
 * 进行中的任务要和服务器的提交时间比较，但浏览器的系统时间可能不准，还可能中途被改。
 * 这里不看系统时间：用响应头里的服务器时间校准，再用浏览器的单调计时器（performance.now）往前推算。
 */
export class ServerClock {
  /** 服务器时间减去单调计时器读数，真实值在这个区间内 */
  private low = -Infinity;
  private high = Infinity;

  /** sentAt、receivedAt 是发出请求和收到响应时单调计时器的读数 */
  sample(dateHeader: string | null, sentAt: number, receivedAt: number): void {
    const date = dateHeader === null ? NaN : Date.parse(dateHeader);
    if (Number.isNaN(date)) {
      return;
    }
    // 响应头只精确到秒；多次响应取交集，误差会越来越小
    const low = date - receivedAt;
    const high = date + 1000 - sentAt;
    const agrees = low <= this.high && high >= this.low;
    // 对不上说明电脑休眠过或服务器校过时间，以最新的为准
    this.low = agrees ? Math.max(low, this.low) : low;
    this.high = agrees ? Math.min(high, this.high) : high;
  }

  /** 推算的服务器时间；还没有任何响应时为 null */
  now(at: number): number | null {
    return Number.isFinite(this.low) ? (this.low + this.high) / 2 + at : null;
  }
}

const clock = new ServerClock();

/** 现在的服务器时间（毫秒）；这个页面还没有收到过接口的答复时为 null */
export const serverNow = (): number | null => clock.now(performance.now());

/** 本页提交的任务：发出提交请求时单调计时器的读数 */
const submittedAt = new Map<string, number>();
const toleranceMs = 2_000;

export function noteServerTime(response: Response, sentAt: number): void {
  clock.sample(response.headers.get("date"), sentAt, performance.now());
}

export function noteSubmitted(taskId: string, sentAt: number): void {
  submittedAt.set(taskId, sentAt);
}

/** 两种算法取一个：本页提交的从提交时刻起算；休眠会让单调计时器停走，和服务器差得多时以服务器为准 */
export function pickElapsed(local: number | null, server: number | null): number | null {
  const elapsed = local !== null && (server === null || Math.abs(server - local) <= toleranceMs) ? local : server;
  return elapsed === null ? null : Math.max(0, elapsed);
}

const unconfirmedMs = 5_000;

/** 计时最多比最近一次确认“任务仍在进行”的时刻多走 5 秒：断网或在后台时任务可能早已结束，不能一直往上加 */
export function confirmedNow(now: number, confirmedAt: number): number {
  return Math.min(now, confirmedAt + unconfirmedMs);
}

/** 到 at 为止（单调计时器读数）任务已经等了多久（毫秒）；无法判断时为 null */
export function elapsedSince(taskId: string, createdAt: string, at: number): number | null {
  const sentAt = submittedAt.get(taskId);
  const serverNow = clock.now(at);
  const created = Date.parse(createdAt);
  return pickElapsed(sentAt === undefined ? null : at - sentAt, serverNow === null || Number.isNaN(created) ? null : serverNow - created);
}
