import { expect, test } from "bun:test";
import { ResponseOrder, pollIntervalMs, retryDelay } from "../components/polling";

test("a late response never overwrites a newer one", () => {
  const order = new ResponseOrder();
  const first = order.next();
  const second = order.next();
  expect(order.accept(second)).toBe(true);
  expect(order.accept(first)).toBe(false);
  expect(order.accept(order.next())).toBe(true);
});

test("responses slower than the polling interval are still applied", () => {
  // 每次返回时都已经发出了更新的请求；如果只认最后发出的，界面永远不会更新
  const order = new ResponseOrder();
  const sent = [order.next(), order.next(), order.next()];
  expect(sent.map((item) => order.accept(item))).toEqual([true, true, true]);
});

test("a dropped response does not block the ones after it", () => {
  const order = new ResponseOrder();
  const [first, second, third] = [order.next(), order.next(), order.next()];
  expect(order.accept(second)).toBe(true);
  expect(order.accept(first)).toBe(false);
  expect(order.accept(third)).toBe(true);
});

test("retries back off and stay below ten seconds", () => {
  const delays = [1, 2, 3, 4, 50].map(retryDelay);
  expect(delays).toEqual([2_800, 5_600, 10_000, 10_000, 10_000]);
  expect(retryDelay(0)).toBe(pollIntervalMs);
});
