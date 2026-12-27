import { appConfig } from "../lib/config";
import { failStuckTasks, getDb, getImageConcurrencySetting } from "../lib/db";
import { runMaintenance } from "../lib/maintenance";
import { processQueuedTasks } from "../lib/queue";

const cleanupIntervalMs = 60 * 60 * 1000;
const stuckTaskSweepIntervalMs = 60 * 1000;
const stuckTaskMarginMs = 60 * 1000;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function sweepStuckTasks(): void {
  try {
    const failed = failStuckTasks(appConfig.imageRequestTimeoutMs + stuckTaskMarginMs);
    if (failed > 0) {
      console.log(`failed ${failed} stuck image task(s)`);
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "stuck task sweep failed");
  }
}

async function main(): Promise<void> {
  getDb();
  console.log("image worker started");
  sweepStuckTasks();
  // 独立计时：主循环会等待当前批次完成，不能依赖它触发。
  setInterval(sweepStuckTasks, stuckTaskSweepIntervalMs);
  let lastCleanupAt = 0;

  while (true) {
    try {
      const concurrency = getImageConcurrencySetting();
      const processed = await processQueuedTasks(concurrency);
      if (processed > 0) {
        console.log(`processed ${processed} image task(s), concurrency=${concurrency}`);
      }
      if (Date.now() - lastCleanupAt > cleanupIntervalMs) {
        lastCleanupAt = Date.now();
        await runMaintenance();
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : "unknown worker error";
      console.error(message);
    }

    await sleep(appConfig.workerPollIntervalMs);
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
