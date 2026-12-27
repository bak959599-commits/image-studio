import { deleteExpiredSessions, recordMonthlyCreditResets } from "./db";
import { cleanupEmailCodes } from "./email-code-cleanup";
import { cleanupExpiredGeneratedImages } from "./image-cleanup";
import { cleanupRechargeOrders } from "./recharge-cleanup";
import { cleanupCalls } from "./redeem-cleanup";

/** worker 每小时执行一次。各项互不影响：一项失败时记录原因，继续执行其余的 */
export async function runMaintenance(): Promise<void> {
  const steps: Array<[string, () => string | null | Promise<string | null>]> = [
    ["monthly credit reset", () => {
      recordMonthlyCreditResets();
      return null;
    }],
    ["recharge order cleanup", () => {
      const removed = cleanupRechargeOrders();
      return removed > 0 ? `removed ${removed} unpaid recharge order(s)` : null;
    }],
    ["redeem call log cleanup", () => {
      const removed = cleanupCalls();
      return removed > 0 ? `removed ${removed} old redeem API call record(s)` : null;
    }],
    ["email code cleanup", () => {
      const removed = cleanupEmailCodes();
      return removed > 0 ? `removed ${removed} old email code(s)` : null;
    }],
    ["session cleanup", () => {
      const removed = deleteExpiredSessions();
      return removed > 0 ? `removed ${removed} expired session(s)` : null;
    }],
    ["image cleanup", async () => {
      const { deleted, retentionDays } = await cleanupExpiredGeneratedImages();
      return deleted > 0 ? `cleaned ${deleted} expired image(s), retention=${retentionDays}d` : null;
    }],
  ];
  for (const [name, run] of steps) {
    try {
      const message = await run();
      if (message) {
        console.log(message);
      }
    } catch (error) {
      console.error(`${name} failed: ${error instanceof Error ? error.message : "unknown error"}`);
    }
  }
}
