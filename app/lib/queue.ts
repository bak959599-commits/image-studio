import {
  claimQueuedTasks,
  completeTask,
  createId,
  getGenerationTask,
  getImageFilePathById,
  isTaskStopped,
  markTaskFailed,
  recordImageTimeoutFailure,
  recordTaskUpstreamUsage,
  resetImageTimeoutStreak,
  touchTaskHeartbeat,
  updateTaskProgressStage,
} from "./db";
import type { CompletedImage } from "./db";
import { normalizeImageConcurrency } from "./concurrency";
import { readImageDimensions } from "./image-dimensions";
import { callImageModel, createUpstreamMeter } from "./image-provider";
import { isModelTimeoutMessage } from "./model-error";
import { deleteStorageFile, parseSize, saveGeneratedImageFile } from "./storage";
import type { GenerationTaskRow } from "./types";

const heartbeatIntervalMs = 20_000;

export async function processNextQueuedTask(): Promise<boolean> {
  const task = claimQueuedTasks(1)[0];
  if (!task) {
    return false;
  }

  await processClaimedTask(task);
  return true;
}

/** 更新连续超时计数；触发自动降并发时把说明附在原因后面 */
function trackTimeouts(reason: string | null): string | null {
  if (!reason || !isModelTimeoutMessage(reason)) {
    resetImageTimeoutStreak();
    return reason;
  }
  const timeout = recordImageTimeoutFailure();
  return timeout.degraded
    ? `${reason} 已连续 ${timeout.timeoutStreak} 次超时，系统已自动把并发请求数从 ${timeout.previousConcurrency} 降到 1。`
    : reason;
}

async function processClaimedTask(task: GenerationTaskRow): Promise<void> {
  const files: string[] = [];
  let completed = false;
  try {
    let extraRefIds: string[] = [];
    try {
      extraRefIds = task.reference_image_ids ? JSON.parse(task.reference_image_ids) : [];
    } catch {
      // malformed JSON, treat as empty
    }
    const allRefIds = Array.from(
      new Set(
        [task.source_image_id, task.reference_image_id, ...extraRefIds].filter((id): id is string => Boolean(id)),
      ),
    );
    const sourceImagePaths = allRefIds
      .map((id) => getImageFilePathById(id))
      .filter((filePath): filePath is string => Boolean(filePath));
    updateTaskProgressStage(task.id, "generating");
    const meter = createUpstreamMeter();
    const { images, shortfall } = await runWithTaskCancellation(task.id, (signal) =>
      callImageModel(task, sourceImagePaths, signal, meter),
    ).finally(() => {
      if (meter.channel) {
        recordTaskUpstreamUsage(task.id, meter);
      }
    });
    updateTaskProgressStage(task.id, "saving");
    const fallbackRatio = parseSize(task.size);
    const saved: CompletedImage[] = [];

    for (const item of images) {
      const id = createId("img");
      const filePath = await saveGeneratedImageFile({
        taskId: task.id,
        imageId: id,
        bytes: item.bytes,
        mimeType: item.mimeType,
      });
      files.push(filePath);

      const pixels = readImageDimensions(item.bytes);
      saved.push({
        id,
        filePath,
        width: pixels?.width ?? fallbackRatio.width,
        height: pixels?.height ?? fallbackRatio.height,
        pixels,
      });
    }

    // 保存期间任务可能已被停止并退款；是否仍可交付由 completeTask 在事务里判断。
    completed = completeTask(task.id, saved, trackTimeouts(shortfall));
  } catch (error) {
    if (isTaskStopped(task.id)) {
      return;
    }
    const message = error instanceof Error ? error.message : "生成任务处理失败";
    markTaskFailed(task.id, trackTimeouts(message) ?? message);
  } finally {
    if (!completed) {
      await Promise.allSettled(files.map(deleteStorageFile));
    }
  }
}

export async function processQueuedTasks(maxTasks = 1): Promise<number> {
  const concurrency = normalizeImageConcurrency(maxTasks);
  const tasks = claimQueuedTasks(concurrency);
  await Promise.all(tasks.map((task) => processClaimedTask(task)));
  return tasks.length;
}

async function runWithTaskCancellation<T>(
  taskId: string,
  operation: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let lastHeartbeatAt = Date.now();
  const timer = setInterval(() => {
    const current = getGenerationTask(taskId);
    if (!current || current.status !== "processing") {
      controller.abort();
    } else if (Date.now() - lastHeartbeatAt >= heartbeatIntervalMs) {
      lastHeartbeatAt = Date.now();
      touchTaskHeartbeat(taskId);
    }
  }, 500);

  try {
    return await operation(controller.signal);
  } finally {
    clearInterval(timer);
  }
}
