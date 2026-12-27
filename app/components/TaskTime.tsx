"use client";

import { useEffect, useReducer, useRef } from "react";
import { ApiError, apiJson } from "@/components/client-api";
import { confirmedNow, elapsedSince } from "@/components/server-clock";
import { formatWholeSeconds, taskDurationText } from "@/components/task-duration";
import type { TaskTimes } from "@/components/task-duration";
import type { PublicTask } from "@/lib/types";

/** 每次响应都会带来新的任务对象：第一次见到它的时刻，就是最近一次确认任务仍在进行的时刻 */
const firstSeen = new WeakMap<object, number>();

function confirmedAt(seen: object): number {
  const known = firstSeen.get(seen);
  if (known !== undefined) {
    return known;
  }
  const now = performance.now();
  firstSeen.set(seen, now);
  return now;
}

/** 进行中的任务：每秒走动的“已用时 12 秒” */
function TaskElapsed({ taskId, createdAt, seen }: { taskId: string; createdAt: string; seen: object }) {
  const [, refresh] = useReducer((count: number) => count + 1, 0);
  const shownRef = useRef(0);

  useEffect(() => {
    let timer = 0;
    // 每次都重新计算，不累加；对准下一个整秒，不会跳数
    const tick = (): void => {
      window.clearTimeout(timer);
      refresh();
      timer = window.setTimeout(tick, 1000 - ((elapsedSince(taskId, createdAt, performance.now()) ?? 0) % 1000) + 10);
    };
    const handleVisible = (): void => {
      if (document.visibilityState === "visible") {
        tick(); // 在后台时计时器会被浏览器放慢，回来时立即更正
      }
    };
    tick();
    document.addEventListener("visibilitychange", handleVisible);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", handleVisible);
    };
  }, [createdAt, taskId]);

  const elapsed = elapsedSince(taskId, createdAt, confirmedNow(performance.now(), confirmedAt(seen)));
  if (elapsed === null) {
    return null;
  }
  // 校准变精确时可能小幅回退，不让数字倒着走
  const shown = shownRef.current - elapsed > 0 && shownRef.current - elapsed <= 2_000 ? shownRef.current : elapsed;
  shownRef.current = shown;
  return <span className="task-time">已用时 {formatWholeSeconds(shown)}</span>;
}

/** 窄处只在“（其中排队…）”前换行，不会把数字和单位拆开 */
export function DurationText({ text }: { text: string }) {
  const [total, queued] = text.split("（");
  return (
    <>
      <span className="no-break">{total}</span>
      {queued ? <span className="no-break">（{queued}</span> : null}
    </>
  );
}

/**
 * 任务状态旁的时间：进行中显示已用时，结束后显示用时。
 * seen 是响应里的任务对象；task 是渲染时临时拼的对象时必须另外传，否则每次重新渲染都会被当成一次新的确认
 */
export function TaskTime({ task, seen = task }: { task: TaskTimes & { id: string; status: PublicTask["status"] }; seen?: object }) {
  if (task.status === "queued" || task.status === "processing") {
    return <TaskElapsed key={task.id} taskId={task.id} createdAt={task.createdAt} seen={seen} />;
  }
  const text = taskDurationText(task);
  return text ? <span className="task-time"><DurationText text={text} /></span> : null;
}

/** 按任务缓存，同一张图或同一组图重复打开时不再请求 */
const durations = new Map<string, string | null>();
const loading = new Map<string, Promise<void>>();

function loadDuration(taskId: string): Promise<void> {
  const current = loading.get(taskId);
  if (current) {
    return current;
  }
  const request = apiJson<{ task: PublicTask }>(`/api/generation-tasks/${encodeURIComponent(taskId)}`)
    .then(({ task }) => {
      if (task.completedAt !== null) {
        durations.set(taskId, taskDurationText(task));
      }
    })
    .catch((caught: unknown) => {
      if (caught instanceof ApiError && (caught.status === 403 || caught.status === 404)) {
        durations.set(taskId, null); // 查不到就不显示；网络问题不记，下次打开再试
      }
    })
    .finally(() => loading.delete(taskId));
  loading.set(taskId, request);
  return request;
}

/** 只有任务编号时查用时：查到之前、查不到时都是 null。始终按当前编号取值，晚到的响应不会填到别处 */
function useDurationText(taskId: string): string | null {
  const [, refresh] = useReducer((count: number) => count + 1, 0);

  useEffect(() => {
    if (durations.has(taskId)) {
      return;
    }
    let active = true;
    void loadDuration(taskId).then(() => {
      if (active) {
        refresh();
      }
    });
    return () => {
      active = false;
    };
  }, [taskId]);

  return durations.get(taskId) ?? null;
}

/** 历史大图的用时。图片接口没有任务时间，打开时再查；先占住一行，查到后按钮不会跳动。一次多张时是整批的用时，和“任务消耗”一样标明 */
export function ImageDuration({ taskId }: { taskId: string }) {
  const text = useDurationText(taskId);
  return <small className="image-duration">{text ? <DurationText text={`任务${text}`} /> : null}</small>;
}

/** 画布节点详情里的用时，和尺寸、张数并列 */
export function NodeDuration({ taskId }: { taskId: string }) {
  const text = useDurationText(taskId);
  return text ? <span>{text}</span> : null;
}
