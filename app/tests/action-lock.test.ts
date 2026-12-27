import { describe, expect, test } from "bun:test";
import { createActionLock, repeatGuardMs } from "../components/action-lock";

function clock(start = 1_000) {
  let time = start;
  return { now: () => time, advance: (ms: number) => { time += ms; } };
}

describe("同一个按钮的重复点击", () => {
  test("进行中不能再执行", () => {
    const time = clock();
    const lock = createActionLock(time.now);
    expect(lock.acquire("generate")).toBe(true);
    time.advance(5_000);
    expect(lock.acquire("generate")).toBe(false);
    expect([...lock.running()]).toEqual(["generate"]);
  });

  test("答复很快时，双击的第二下落在完成之后，也不执行", () => {
    for (const gap of [0, 60, 120, 200, 350, 500]) {
      const time = clock();
      const lock = createActionLock(time.now);
      expect(lock.acquire("generate")).toBe(true);
      time.advance(1);
      lock.release("generate");
      time.advance(gap);
      expect(lock.acquire("generate")).toBe(false);
    }
  });

  test("答复慢时，保护时间从完成那一刻算起", () => {
    const time = clock();
    const lock = createActionLock(time.now);
    lock.acquire("generate");
    time.advance(3_000);
    lock.release("generate");
    time.advance(repeatGuardMs - 1);
    expect(lock.acquire("generate")).toBe(false);
    time.advance(1);
    expect(lock.acquire("generate")).toBe(true);
  });

  test("过了保护时间可以再次执行，并且重新受保护", () => {
    const time = clock();
    const lock = createActionLock(time.now);
    lock.acquire("generate");
    lock.release("generate");
    time.advance(repeatGuardMs);
    expect(lock.acquire("generate")).toBe(true);
    lock.release("generate");
    time.advance(10);
    expect(lock.acquire("generate")).toBe(false);
  });

  test("被挡住的点击不会延长保护时间", () => {
    const time = clock();
    const lock = createActionLock(time.now);
    lock.acquire("generate");
    lock.release("generate");
    for (let passed = 0; passed < repeatGuardMs; passed += 100) {
      expect(lock.acquire("generate")).toBe(false);
      time.advance(100);
    }
    expect(lock.acquire("generate")).toBe(true);
  });

  test("不同按钮互不影响", () => {
    const time = clock();
    const lock = createActionLock(time.now);
    expect(lock.acquire("image:1")).toBe(true);
    expect(lock.acquire("image:2")).toBe(true);
    lock.release("image:1");
    expect(lock.acquire("image:1")).toBe(false);
    expect([...lock.running()]).toEqual(["image:2"]);
    lock.release("image:2");
    expect(lock.running().size).toBe(0);
    expect(lock.acquire("chat")).toBe(true);
  });

  test("没有占住的 key 结束时不产生保护", () => {
    const time = clock();
    const lock = createActionLock(time.now);
    lock.release("generate");
    expect(lock.acquire("generate")).toBe(true);
  });

  test("running 每次返回新的集合", () => {
    const lock = createActionLock(clock().now);
    lock.acquire("a");
    const first = lock.running();
    lock.acquire("b");
    expect([...first]).toEqual(["a"]);
    expect(lock.running() === first).toBe(false);
  });
});
