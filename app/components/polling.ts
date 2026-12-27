/** 定时刷新用到的规则：响应的先后，和出错后的重试间隔 */

/**
 * 同一份数据会同时有几个请求在路上，晚到的旧响应不能盖掉新的。
 * 只丢弃“比已经采用的更旧”的响应；不能写成“不是最后发出的就丢弃”，否则网络慢于刷新间隔时界面永远不会更新。
 */
export class ResponseOrder {
  private sent = 0;
  private applied = 0;

  /** 发出请求前取一个序号 */
  next(): number {
    this.sent += 1;
    return this.sent;
  }

  /** 收到响应后问一下能不能采用 */
  accept(order: number): boolean {
    if (order < this.applied) {
      return false;
    }
    this.applied = order;
    return true;
  }
}

export const pollIntervalMs = 1_400;
const maxRetryMs = 10_000;

/** 连续失败时逐次加长间隔：2.8 秒、5.6 秒，最长 10 秒 */
export function retryDelay(failures: number): number {
  return Math.min(maxRetryMs, pollIntervalMs * 2 ** Math.min(failures, 10));
}
