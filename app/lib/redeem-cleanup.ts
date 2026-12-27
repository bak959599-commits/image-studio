import { atomic } from "./db";
import { deleteOldCalls } from "./redeem-store";

const daysAgo = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();

/**
 * 清理开放接口的调用记录，由 worker 每小时调用。生成、作废了什么永久记在批次和操作记录里，不受影响。
 * 每一类分别限制总量：密钥不对的任何人都能发来，被停用的密钥也可能一直有人在试，只按时间清理的话 90 天能攒下几百万条。
 */
export const cleanupCalls = (): number =>
  atomic(
    (database) =>
      deleteOldCalls(database, "changing", { before: daysAgo(90), keep: 1_000_000 }) +
      deleteOldCalls(database, "replay", { before: daysAgo(7), keep: 50_000 }) +
      deleteOldCalls(database, "other", { before: daysAgo(7), keep: 50_000 }) +
      deleteOldCalls(database, "unknown", { before: daysAgo(7), keep: 1_000 }),
  );
