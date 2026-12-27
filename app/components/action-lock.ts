// 同一个按钮的重复点击：进行中不再执行，完成后的一小段时间内也不执行。
// 答复很快时，双击的第二下会落在第一次完成之后，只挡“进行中”会提交两次、扣两次费。

/** 比系统默认的双击间隔（500 毫秒）略长：第二下一定落在这段时间里 */
export const repeatGuardMs = 600;

export interface ActionLock {
  /** 可以执行时占住并返回 true；进行中或刚完成时返回 false */
  acquire(key: string): boolean;
  /** 操作结束：不再算进行中，但 repeatGuardMs 内仍不接受同一个 key */
  release(key: string): void;
  /** 正在进行的 key，每次返回新的集合 */
  running(): ReadonlySet<string>;
}

export function createActionLock(now: () => number = () => performance.now(), guardMs: number = repeatGuardMs): ActionLock {
  const active = new Set<string>();
  const finishedAt = new Map<string, number>();

  function guarded(key: string, time: number): boolean {
    const finished = finishedAt.get(key);
    return finished !== undefined && time - finished < guardMs;
  }

  return {
    acquire(key) {
      const time = now();
      if (active.has(key) || guarded(key, time)) {
        return false;
      }
      finishedAt.delete(key);
      active.add(key);
      return true;
    },
    release(key) {
      if (!active.delete(key)) {
        return;
      }
      const time = now();
      for (const other of [...finishedAt.keys()]) {
        if (!guarded(other, time)) {
          finishedAt.delete(other);
        }
      }
      finishedAt.set(key, time);
    },
    running: () => new Set(active),
  };
}
