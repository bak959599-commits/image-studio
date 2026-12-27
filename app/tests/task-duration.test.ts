import { expect, test } from "bun:test";
import { ServerClock, confirmedNow, pickElapsed } from "../components/server-clock";
import { formatDuration, formatWholeSeconds, taskDuration, taskDurationText } from "../components/task-duration";

const created = "2026-12-24T12:00:00.000Z";
const after = (seconds: number) => new Date(Date.parse(created) + seconds * 1000).toISOString();
const task = (total: number | null, queued: number | null = 0) => ({
  createdAt: created,
  startedAt: queued === null ? null : after(queued),
  completedAt: total === null ? null : after(total),
});

test("formats durations at every boundary", () => {
  const cases: Array<[number, string]> = [
    [0.05, "0.1 秒"], [0.01, "0.1 秒"], [0.44, "0.4 秒"], [8, "8.0 秒"], [8.4, "8.4 秒"], [9.94, "9.9 秒"],
    [9.95, "10 秒"], [10.4, "10 秒"], [23, "23 秒"], [59.4, "59 秒"], [59.6, "1 分 0 秒"], [60, "1 分 0 秒"], [72, "1 分 12 秒"],
    [3599.6, "1 小时 0 分 0 秒"], [3600, "1 小时 0 分 0 秒"], [3725, "1 小时 2 分 5 秒"], [90061, "25 小时 1 分 1 秒"],
  ];
  for (const [seconds, text] of cases) {
    expect(formatDuration(seconds * 1000)).toBe(text);
  }
});

test("the running timer only counts whole seconds and never goes below zero", () => {
  expect(formatWholeSeconds(-5_000)).toBe("0 秒");
  expect(formatWholeSeconds(999)).toBe("0 秒");
  expect(formatWholeSeconds(12_999)).toBe("12 秒");
  expect(formatWholeSeconds(59_999)).toBe("59 秒");
  expect(formatWholeSeconds(60_000)).toBe("1 分 0 秒");
});

test("measures from submission to completion", () => {
  expect(taskDurationText(task(23))).toBe("用时 23 秒");
  expect(taskDurationText(task(8.4))).toBe("用时 8.4 秒");
});

test("mentions queueing from three seconds on", () => {
  expect(taskDurationText(task(23, 2.999))).toBe("用时 23 秒");
  expect(taskDurationText(task(23, 3))).toBe("用时 23 秒（其中排队 3 秒）");
  expect(taskDurationText(task(152, 72.9))).toBe("用时 2 分 32 秒（其中排队 1 分 12 秒）");
});

test("a task canceled before it started only shows the total", () => {
  expect(taskDurationText(task(12, null))).toBe("用时 12 秒");
});

test("missing or impossible times show nothing", () => {
  expect(taskDurationText(task(null))).toBeNull();
  expect(taskDurationText(task(-5))).toBeNull();
  expect(taskDurationText(task(0))).toBeNull();
  expect(taskDurationText({ ...task(5), completedAt: "" })).toBeNull();
  expect(taskDurationText({ ...task(5), createdAt: "not a date" })).toBeNull();
  // 开始时间不合理时只是不提排队
  expect(taskDuration(task(5, 8))).toEqual({ total: 5000, queued: null });
  expect(taskDuration(task(5, -8))).toEqual({ total: 5000, queued: null });
});

test("the server clock narrows down with every response and ignores the browser clock", () => {
  const clock = new ServerClock();
  expect(clock.now(0)).toBeNull();
  const epoch = Date.parse(created); // 单调计时器为 0 时服务器的真实时间
  const respond = (sentAt: number, receivedAt: number) => {
    const handledAt = (sentAt + receivedAt) / 2;
    clock.sample(new Date(Math.floor((epoch + handledAt) / 1000) * 1000).toUTCString(), sentAt, receivedAt);
  };
  respond(400, 500);
  expect(Math.abs((clock.now(500) ?? 0) - (epoch + 500))).toBeLessThanOrEqual(600);
  for (const at of [3_300, 6_150, 9_010, 11_880, 14_700]) {
    respond(at, at + 80);
  }
  expect(Math.abs((clock.now(20_000) ?? 0) - (epoch + 20_000))).toBeLessThanOrEqual(250);
  clock.sample(null, 0, 0);
  clock.sample("garbage", 0, 0);
  expect(clock.now(20_000) === null).toBe(false);
});

test("the server clock starts over when a response contradicts it, e.g. after the computer slept", () => {
  const clock = new ServerClock();
  const epoch = Date.parse(created);
  clock.sample(new Date(epoch).toUTCString(), 0, 50);
  clock.sample(new Date(epoch + 600_000).toUTCString(), 1_000, 1_050); // 单调计时器只走了 1 秒，服务器过了 10 分钟
  expect(Math.abs((clock.now(1_050) ?? 0) - (epoch + 600_000))).toBeLessThanOrEqual(1_000);
});

test("tasks submitted here count from the submission, others from the server time", () => {
  expect(pickElapsed(5_000, 5_400)).toBe(5_000);
  expect(pickElapsed(5_000, null)).toBe(5_000);
  expect(pickElapsed(null, 7_000)).toBe(7_000);
  expect(pickElapsed(5_000, 600_000)).toBe(600_000); // 休眠后以服务器为准
  expect(pickElapsed(null, -300)).toBe(0);
  expect(pickElapsed(null, null)).toBeNull();
});

test("the running timer stops shortly after the last confirmation that the task is still running", () => {
  expect(confirmedNow(12_000, 10_000)).toBe(12_000);
  expect(confirmedNow(15_000, 10_000)).toBe(15_000);
  expect(confirmedNow(600_000, 10_000)).toBe(15_000); // 断网十分钟也只多走 5 秒
});
