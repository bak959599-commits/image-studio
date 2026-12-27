import { ApiError } from "@/components/client-api";
import { pollIntervalMs, retryDelay } from "@/components/polling";
import type { PublicTask } from "@/lib/types";
import { inTime } from "./in-time";
import { refusalText } from "./problem-text";

interface FollowerOptions {
  fetchTask: (taskId: string) => Promise<PublicTask>;
  /** 每次查到的状态，包括最后一次 */
  onTask: (task: PublicTask) => void;
  /** 服务器说任务不存在或无权查看：是真的没有了，还是登录的账号换了。问不到时抛错，过一会儿再查 */
  isGone: () => Promise<boolean>;
  /** 任务没有了，不再查 */
  onGone: (taskId: string, message: string) => void;
  /** 是否有任务暂时查不到（断网、网关错误） */
  onTrouble: (trouble: boolean) => void;
  /** 登录过期：任务没有失败，重新登录后接着查 */
  onSignedOut: () => void;
  intervalMs?: number;
  retryMs?: (failures: number) => number;
  timeoutMs?: number;
}

interface Followed {
  timer: ReturnType<typeof setTimeout> | undefined;
  failures: number;
  /** 上次服务器说没有这个任务，而登录的确实是自己。再查一次还是这样才算数 */
  refused: boolean;
}

/** 一次恢复很多任务时错开查询 */
const startGapMs = 150;

export const isEnded = (task: Pick<PublicTask, "status">): boolean => task.status === "succeeded" || task.status === "failed";

/** 查询还没有结果的任务，每个任务只有一条轮询 */
export class TaskFollower {
  private readonly followed = new Map<string, Followed>();
  /** 已经查到结果的任务。画布上又出现等它的节点时（例如剪切后粘贴）还会再查，但不能不间断地查 */
  private readonly ended = new Set<string>();
  private readonly intervalMs: number;
  private readonly retryMs: (failures: number) => number;
  private readonly timeoutMs: number;

  constructor(private readonly options: FollowerOptions) {
    this.timeoutMs = options.timeoutMs ?? 25_000;
    this.intervalMs = options.intervalMs ?? pollIntervalMs;
    this.retryMs = options.retryMs ?? retryDelay;
  }

  /** 已经在查的不重复 */
  follow(taskIds: Iterable<string>, firstDelayMs = 0): void {
    let order = 0;
    for (const taskId of taskIds) {
      if (!this.followed.has(taskId)) {
        this.followed.set(taskId, { timer: undefined, failures: 0, refused: false });
        this.schedule(taskId, this.ended.has(taskId) ? this.intervalMs : firstDelayMs + order * startGapMs);
        order += 1;
      }
    }
  }

  /** 正等着重试的不等了，马上查（用户说已经登录了，或回到了这个标签页） */
  hurry(): void {
    let order = 0;
    for (const [taskId, entry] of this.followed) {
      const isWaiting = entry.failures > 0 && entry.timer !== undefined; // 正在路上的不再发一条
      entry.failures = 0;
      if (isWaiting) {
        this.schedule(taskId, order * startGapMs);
        order += 1;
      }
    }
  }

  /** 不再查；还在路上的查询回来后也不算 */
  forget(taskId: string): void {
    const entry = this.followed.get(taskId);
    if (entry) {
      clearTimeout(entry.timer);
      this.followed.delete(taskId);
      this.reportTrouble();
    }
  }

  stop(): void {
    for (const taskId of [...this.followed.keys()]) {
      this.forget(taskId);
    }
  }

  private schedule(taskId: string, delay: number): void {
    const entry = this.followed.get(taskId);
    if (entry) {
      clearTimeout(entry.timer);
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        void this.check(taskId, entry);
      }, delay);
    }
  }

  private async check(taskId: string, entry: Followed): Promise<void> {
    let task: PublicTask;
    // 只包住请求：处理结果时出错不能当成网络问题重试
    try {
      task = await inTime(this.timeoutMs, () => this.options.fetchTask(taskId));
    } catch (caught) {
      if (this.followed.get(taskId) === entry) {
        await this.handleProblem(taskId, entry, caught);
      }
      return;
    }
    if (this.followed.get(taskId) !== entry) {
      return;
    }
    entry.failures = 0;
    entry.refused = false;
    if (isEnded(task)) {
      this.ended.add(taskId);
      this.forget(taskId);
    } else {
      this.reportTrouble();
      this.schedule(taskId, this.intervalMs);
    }
    this.options.onTask(task);
  }

  /** 断网、网关错误、登录过期都不代表任务失败，继续查；只有任务已不存在或无权查看时才放弃 */
  private async handleProblem(taskId: string, entry: Followed, caught: unknown): Promise<void> {
    const status = caught instanceof ApiError ? caught.status : null;
    if (status === 403 || status === 404) {
      const gone = await this.options.isGone().catch(() => false);
      if (this.followed.get(taskId) !== entry) {
        return; // 等的时候已经不用查了，例如发现换了账号
      }
      if (gone && !entry.refused) {
        // 可能是用别人的身份查的，问归属之前刚好换了回来
        entry.refused = true;
        this.schedule(taskId, this.intervalMs);
        return;
      }
      if (gone) {
        this.ended.add(taskId);
        this.forget(taskId);
        this.options.onGone(taskId, caught instanceof ApiError ? refusalText(caught.status, caught.message) : "任务不存在");
        return;
      }
    }
    if (status === 401) {
      this.options.onSignedOut();
    }
    entry.failures += 1;
    this.reportTrouble();
    this.schedule(taskId, this.retryMs(entry.failures));
  }

  private reportTrouble(): void {
    this.options.onTrouble([...this.followed.values()].some((entry) => entry.failures > 0));
  }
}
