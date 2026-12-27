// 结果页怎样得知订单到账：进页面读一次，还没到账就向支付平台核对一次，再定时读本站的订单。不依赖界面，便于测试。
import { ApiError } from "@/components/client-api";
import { ResponseOrder } from "@/components/polling";
import type { RechargeCheckResult, RechargeOrder } from "@/lib/recharge-types";

export interface CheckResponse {
  order: RechargeOrder;
  result: RechargeCheckResult;
  /** 服务端写好的说明，直接显示；已到账时为 null */
  message: string | null;
}

export interface OrderApi {
  read(orderNo: string): Promise<RechargeOrder>;
  check(orderNo: string): Promise<CheckResponse>;
}

export interface WatchView {
  order: RechargeOrder | null;
  /** 最近一次核对的答复。自动核对遇到“太频繁”是正常的，不记在这里 */
  outcome: { result: RechargeCheckResult; message: string | null } | null;
  /** waiting 自动确认中；idle 不再自动确认；foreign 订单不属于当前账号 */
  phase: "loading" | "waiting" | "idle" | "foreign";
  /** 正在向支付平台核对 */
  checking: boolean;
  /** 刚核对过，“我已付款”要等几秒才能再点 */
  coolingDown: boolean;
  /** 最近一次请求出错的原因，之后的请求成功时清空 */
  problem: unknown;
}

export const readIntervalMs = 3_000;
export const watchForMs = 120_000;
/** 服务端规定同一笔订单 5 秒内只能核对一次 */
export const checkIntervalMs = 5_000;

/** 需要管理员处理或已经作废：不是“没付款”，不再自动确认，也不能继续付款 */
const adminResults: readonly RechargeCheckResult[] = ["mismatch", "merchant_changed", "too_old", "abnormal", "voided"];
export const needsAdmin = (result: RechargeCheckResult): boolean => adminResults.includes(result);

/** 有了最终结果：到账或作废。待付款和已过期的都可能还会到账 */
export const isSettled = (order: Pick<RechargeOrder, "status">): boolean => order.status === "paid" || order.status === "voided";

/** 订单不存在、属于别的账号，或这个账号从来没有下过单：对用户来说都是“不属于当前账号” */
export const isForeign = (caught: unknown): boolean =>
  caught instanceof ApiError && (caught.code === "order_not_found" || caught.code === "recharge_disabled");

/**
 * 点“继续付款”并核对之后怎么做：confirm 平台没有收到付款，再确认一次就能跳转；closed 平台没收到，但也不能再付这一笔了。
 * wait、unknown 是没有核对成功，不知道是否已经付过：太频繁的过几秒再核对；联系不上平台的，用户自己查过账单才能付
 * （网关不是 https 时永远联系不上，完全不给入口就再也付不了）。
 */
export function payDecision(result: RechargeCheckResult, payUrl: string | null): "paid" | "admin" | "confirm" | "closed" | "wait" | "unknown" {
  if (result === "paid") {
    return "paid";
  }
  if (needsAdmin(result)) {
    return "admin";
  }
  if (result === "throttled") {
    return "wait";
  }
  if (!payUrl) {
    return "closed";
  }
  return result === "unpaid" ? "confirm" : "unknown";
}

export interface Clock {
  now(): number;
  after(milliseconds: number, run: () => void): () => void;
}

const browserClock: Clock = {
  now: () => Date.now(),
  after: (milliseconds, run) => {
    const timer = window.setTimeout(run, milliseconds);
    return () => window.clearTimeout(timer);
  },
};

type TimerName = "read" | "cooldown";

export class OrderWatch {
  view: WatchView = { order: null, outcome: null, phase: "loading", checking: false, coolingDown: false, problem: null };
  private readonly sequence = new ResponseOrder();
  private readonly timers = new Map<TimerName, () => void>();
  private deadline = 0;
  private reading = false;
  private autoChecksLeft = 2;
  private closed = false;

  constructor(
    private readonly orderNo: string,
    private readonly api: OrderApi,
    private readonly notify: (view: WatchView) => void,
    private readonly clock: Clock = browserClock,
  ) {}

  start(): void {
    this.deadline = this.clock.now() + watchForMs;
    void this.read();
  }

  /** 离开页面：不再发请求，还在路上的答复也不再处理 */
  close(): void {
    this.closed = true;
    this.stopTimers();
  }

  /** 用户点了“我已付款” */
  async checkNow(): Promise<void> {
    if (!this.view.coolingDown) {
      await this.check(true);
    }
  }

  /** 从别的应用切回来：立即读一次，不等下一个周期；停止自动确认之后也读 */
  resume(): void {
    if (!this.isDone()) {
      void this.read();
    }
  }

  private isDone(): boolean {
    const { order, outcome, phase } = this.view;
    return this.closed || phase === "foreign" || (order !== null && isSettled(order)) || (outcome !== null && needsAdmin(outcome.result));
  }

  private async read(): Promise<void> {
    if (this.reading || this.isDone()) {
      return;
    }
    this.reading = true;
    this.cancel("read");
    const sent = this.sequence.next();
    try {
      const order = await this.api.read(this.orderNo);
      this.accept(order, sent, { problem: null });
    } catch (caught) {
      this.fail(caught);
    }
    this.reading = false;
    if (this.isDone()) {
      return;
    }
    if (this.view.order && this.autoChecksLeft === 2) {
      void this.check(false);
    }
    if (this.clock.now() < this.deadline) {
      this.set({ phase: this.view.order ? "waiting" : "loading" });
      this.plan("read", readIntervalMs, () => void this.read());
    } else {
      this.set({ phase: "idle" });
    }
  }

  private async check(byUser: boolean): Promise<void> {
    if (this.view.checking || this.isDone()) {
      return;
    }
    if (!byUser) {
      this.autoChecksLeft -= 1;
    }
    this.set({ checking: true });
    const sent = this.sequence.next();
    let result: RechargeCheckResult | null = null;
    try {
      const answer = await this.api.check(this.orderNo);
      result = answer.result;
      const isRoutine = !byUser && result === "throttled"; // 跳回时服务端刚核对过
      this.accept(answer.order, sent, { problem: null, ...(isRoutine ? {} : { outcome: { result, message: answer.message } }) });
    } catch (caught) {
      this.fail(caught);
    }
    if (this.closed) {
      return;
    }
    this.set({ checking: false, coolingDown: true });
    this.plan("cooldown", checkIntervalMs, () => {
      this.set({ coolingDown: false });
      if (!byUser && result === "throttled" && this.autoChecksLeft > 0) {
        void this.check(false);
      }
    });
  }

  /** 采用一次响应里的订单；比已经采用的更早发出的只丢弃订单，到账之后也不会再变回去 */
  private accept(order: RechargeOrder, sent: number, rest: Partial<WatchView>): void {
    if (this.closed) {
      return;
    }
    const isStale = !this.sequence.accept(sent) || (this.view.order !== null && isSettled(this.view.order));
    this.set({ ...rest, ...(isStale ? {} : { order }) });
    if (this.isDone()) {
      this.finish("idle");
    }
  }

  private fail(caught: unknown): void {
    if (this.closed) {
      return;
    }
    if (isForeign(caught)) {
      this.set({ order: null, outcome: null, problem: null });
      this.finish("foreign");
    } else {
      this.set({ problem: caught });
    }
  }

  private finish(phase: WatchView["phase"]): void {
    this.cancel("read");
    this.set({ phase });
  }

  private set(change: Partial<WatchView>): void {
    if (!this.closed) {
      this.view = { ...this.view, ...change };
      this.notify(this.view);
    }
  }

  private plan(name: TimerName, milliseconds: number, run: () => void): void {
    this.cancel(name);
    this.timers.set(name, this.clock.after(milliseconds, run));
  }

  private cancel(name: TimerName): void {
    this.timers.get(name)?.();
    this.timers.delete(name);
  }

  private stopTimers(): void {
    this.timers.forEach((stop) => stop());
    this.timers.clear();
  }
}
