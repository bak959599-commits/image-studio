import { afterEach, describe, expect, test } from "bun:test";
import { ApiError, apiJson, errorText, isUncertain, postGeneration } from "../components/client-api";
import { reportFailure } from "../components/session";
import { readAmount, shortYuan } from "../components/recharge/amount";
import { describeResult, voidedText, waitingOrder } from "../components/recharge/order-text";
import { checkIntervalMs, OrderWatch, payDecision, readIntervalMs, watchForMs } from "../components/recharge/order-watch";
import type { CheckResponse, WatchView } from "../components/recharge/order-watch";
import type { RechargeCheckResult, RechargeOrder, RechargeStatus } from "../lib/recharge-types";

const orderOf = (status: RechargeStatus, more: Partial<RechargeOrder> = {}): RechargeOrder => ({
  orderNo: "20261224133255843787606914300798", amount: "10.00", credits: 1000, payType: "alipay", payTypeLabel: "支付宝", status, tradeNo: null,
  createdAt: "2026-12-24T13:32:55.000Z", expiresAt: "2026-12-24T14:02:55.000Z", paidAt: status === "paid" ? "2026-12-24T13:40:00.000Z" : null,
  payUrl: status === "pending" ? "https://pay.example.test/submit.php" : null, ...more,
});
const answer = (result: RechargeCheckResult, status: RechargeStatus = "pending", message: string | null = `说明 ${result}`): CheckResponse => ({ order: orderOf(status), result, message });

/** 假的时钟和接口：时间只在 pass() 时前进 */
function setup(options: { read: (call: number) => RechargeOrder | Error | Promise<RechargeOrder>; check?: (call: number) => CheckResponse | Error | Promise<CheckResponse> }) {
  let time = 0;
  let plans: Array<{ at: number; run: () => void }> = [];
  const reads: number[] = [];
  const checks: number[] = [];
  const settle = async <T>(value: T | Error | Promise<T>): Promise<T> => {
    const result = await value;
    if (result instanceof Error) throw result;
    return result;
  };
  const watch = new OrderWatch(
    "order",
    {
      read: () => settle(options.read(reads.push(time))),
      check: () => settle((options.check ?? (() => answer("unpaid")))(checks.push(time))),
    },
    () => undefined,
    {
      now: () => time,
      after: (milliseconds, run) => {
        const plan = { at: time + milliseconds, run };
        plans.push(plan);
        return () => {
          plans = plans.filter((item) => item !== plan);
        };
      },
    },
  );
  const flush = async (): Promise<void> => {
    for (let index = 0; index < 20; index += 1) await Promise.resolve();
  };
  async function pass(milliseconds: number): Promise<void> {
    const end = time + milliseconds;
    for (;;) {
      await flush();
      const next = plans.filter(({ at }) => at <= end).sort((left, right) => left.at - right.at)[0];
      if (!next) break;
      plans = plans.filter((item) => item !== next);
      time = next.at;
      next.run();
    }
    time = end;
    await flush();
  }
  return { watch, reads, checks, pass };
}

describe("watching an order on the result page", () => {
  test("reads, asks the platform once, then only reads every three seconds for two minutes", async () => {
    const { checks, pass, reads, watch } = setup({ read: () => orderOf("pending") });
    watch.start();
    await pass(0);
    expect(watch.view).toMatchObject({ phase: "waiting", outcome: { result: "unpaid" }, coolingDown: true });
    await pass(10_000);
    expect(reads).toEqual([0, 3_000, 6_000, 9_000]);
    await pass(10 * 60_000);
    expect(checks).toEqual([0]);
    expect(reads.at(-1)).toBe(watchForMs);
    expect(watch.view.phase).toBe("idle");
  });

  test("an expired order is asked about and watched as well", async () => {
    const { checks, pass, watch } = setup({ read: (call) => orderOf(call < 3 ? "expired" : "paid") });
    watch.start();
    await pass(readIntervalMs * 2);
    expect(checks.length).toBe(1);
    expect(watch.view).toMatchObject({ phase: "idle", order: { status: "paid" } });
  });

  test("stops at once when the order is paid or voided", async () => {
    for (const status of ["paid", "voided"] as const) {
      const { checks, pass, reads, watch } = setup({ read: () => orderOf(status) });
      watch.start();
      await pass(watchForMs);
      expect([reads.length, checks.length, watch.view.phase]).toEqual([1, 0, "idle"]);
    }
  });

  test("stops when only an administrator can settle it", async () => {
    for (const result of ["mismatch", "merchant_changed", "too_old", "abnormal", "voided"] as const) {
      const { checks, pass, reads, watch } = setup({ read: () => orderOf("pending"), check: () => answer(result) });
      watch.start();
      await pass(watchForMs);
      expect([reads.length, checks.length]).toEqual([1, 1]);
      expect(watch.view).toMatchObject({ phase: "idle", outcome: { result, message: `说明 ${result}` } });
    }
  });

  test("a throttled automatic check is not shown and is tried only once more", async () => {
    const { checks, pass, watch } = setup({ read: () => orderOf("pending"), check: () => answer("throttled") });
    watch.start();
    await pass(1_000);
    expect(watch.view.outcome).toBeNull();
    await pass(60_000);
    expect(checks).toEqual([0, checkIntervalMs]);
    expect(watch.view.outcome).toBeNull();
  });

  test("the button asks again, is unavailable for five seconds, and shows a throttled answer", async () => {
    const { checks, pass, watch } = setup({ read: () => orderOf("pending"), check: (call) => answer(call === 1 ? "unpaid" : "throttled") });
    watch.start();
    await pass(1_000);
    void watch.checkNow();
    await pass(1_000);
    expect(checks.length).toBe(1);
    await pass(4_000);
    void watch.checkNow();
    void watch.checkNow();
    await pass(1_000);
    expect(checks.length).toBe(2);
    expect(watch.view.outcome?.result).toBe("throttled");
    await pass(60_000);
    expect(checks.length).toBe(2);
  });

  test("someone else's order: stops and says so", async () => {
    for (const code of ["order_not_found", "recharge_disabled"]) {
      const { pass, reads, watch } = setup({ read: () => new ApiError("订单不存在", 404, code) });
      watch.start();
      await pass(watchForMs);
      expect([reads.length, watch.view.phase, watch.view.order]).toEqual([1, "foreign", null]);
    }
    const { pass, reads, watch } = setup({ read: () => orderOf("pending"), check: () => new ApiError("订单不存在", 404, "order_not_found") });
    watch.start();
    await pass(watchForMs);
    expect([reads.length, watch.view.phase]).toEqual([1, "foreign"]);
  });

  test("keeps going through a network failure, and checks after the first successful read", async () => {
    const { checks, pass, watch } = setup({ read: (call) => (call < 3 ? new TypeError("Failed to fetch") : orderOf("pending")) });
    watch.start();
    await pass(1_000);
    expect(watch.view).toMatchObject({ phase: "loading", order: null });
    expect(watch.view.problem).toBeInstanceOf(TypeError);
    await pass(5_000);
    expect(checks).toEqual([6_000]);
    expect(watch.view).toMatchObject({ phase: "waiting", problem: null });
  });

  test("a late answer never turns a paid order back", async () => {
    let finish: (value: CheckResponse) => void = () => undefined;
    const { pass, watch } = setup({
      read: (call) => orderOf(call === 1 ? "pending" : "paid"),
      check: () => new Promise((resolve) => { finish = resolve; }),
    });
    watch.start();
    await pass(readIntervalMs);
    expect(watch.view.order?.status).toBe("paid");
    finish(answer("unpaid"));
    await pass(1_000);
    expect(watch.view.order?.status).toBe("paid");
    expect(describeResult(watch.view, "积分")?.title).toBe("充值成功");
  });

  test("coming back to the page reads at once, even after the two minutes", async () => {
    const { pass, reads, watch } = setup({ read: (call) => orderOf(call > 41 ? "paid" : "pending") });
    watch.start();
    await pass(watchForMs + 60_000);
    expect(reads.length).toBe(41);
    watch.resume();
    await pass(0);
    expect(watch.view.order?.status).toBe("paid");
  });

  test("does nothing after leaving the page", async () => {
    const { pass, reads, watch } = setup({ read: () => orderOf("pending") });
    watch.start();
    await pass(1_000);
    watch.close();
    await pass(watchForMs);
    expect(reads.length).toBe(1);
  });
});

describe("what the user is told", () => {
  const view = (change: Partial<WatchView>): WatchView => ({ order: orderOf("pending"), outcome: null, phase: "waiting", checking: false, coolingDown: false, problem: null, ...change });
  const shown = (change: Partial<WatchView>) => describeResult(view(change), "灵石");

  test("results that need an administrator are never shown as unpaid", () => {
    for (const result of ["mismatch", "merchant_changed", "too_old", "abnormal"] as const) {
      expect(shown({ phase: "idle", outcome: { result, message: "服务端的说明" } })).toMatchObject({ title: "需要管理员核实", text: "服务端的说明", canCheck: false });
    }
  });

  test("the server's explanation is kept as it is", () => {
    const message = "支付平台还没有收到这笔付款。如果已经付过，请不要再次付款";
    expect(shown({ outcome: { result: "unpaid", message } })).toMatchObject({ notice: message, canCheck: true });
    expect(shown({ order: orderOf("expired"), outcome: { result: "unpaid", message } })).toMatchObject({ text: "已超过付款时间。如果已经付款，请点“我已付款”核对", notice: message, canCheck: true });
  });

  test("paid and voided", () => {
    expect(shown({ order: orderOf("paid") })).toMatchObject({ badge: { label: "已到账", tone: "success" }, text: "1000 灵石已经到账，可以直接使用。" });
    expect(shown({ order: orderOf("voided") })).toMatchObject({ text: voidedText, canCheck: false });
    expect(shown({ order: orderOf("voided"), outcome: { result: "voided", message: "已作废的说明" } })).toMatchObject({ text: "已作废的说明" });
    // 作废之前核对过：那时的“稍后再试”不能留在页面上
    expect(shown({ order: orderOf("voided"), outcome: { result: "unpaid", message: "稍等片刻再试" } })).toMatchObject({ text: voidedText, notice: null });
  });

  test("continuing to pay always needs another confirmation, and never when an administrator has to look", () => {
    expect(payDecision("unpaid", "https://pay.example.test")).toBe("confirm");
    expect(payDecision("unpaid", null)).toBe("closed");
    // 没有核对成功，不知道是否已经付过：太频繁的只能稍后再核对；联系不上平台的，用户自己查过账单才能付
    expect([payDecision("throttled", "https://pay.example.test"), payDecision("throttled", null)]).toEqual(["wait", "wait"]);
    expect([payDecision("unavailable", "https://pay.example.test"), payDecision("unavailable", null)]).toEqual(["unknown", "closed"]);
    for (const result of ["mismatch", "merchant_changed", "too_old", "abnormal", "voided"] as const) {
      expect(payDecision(result, "https://pay.example.test")).toBe("admin");
    }
    expect(payDecision("paid", null)).toBe("paid");
  });

  test("which order is waiting for confirmation", () => {
    const [a, b] = [{ orderNo: "a", status: "pending" as const }, { orderNo: "b", status: "paid" as const }];
    expect(waitingOrder(null, [a, b])).toEqual({ orderNo: "a", clearSaved: false });
    expect(waitingOrder(null, [b, a])).toEqual({ orderNo: null, clearSaved: false });
    expect(waitingOrder("b", [b])).toEqual({ orderNo: null, clearSaved: true });
    expect(waitingOrder("b", [a, b])).toEqual({ orderNo: "a", clearSaved: true });
    expect(waitingOrder("old", [b])).toEqual({ orderNo: "old", clearSaved: false });
    expect(waitingOrder("a", null)).toEqual({ orderNo: "a", clearSaved: false });
    expect(waitingOrder(null, [])).toEqual({ orderNo: null, clearSaved: false });
  });
});

test("amounts typed by the user", () => {
  const options = { minAmount: "1.00", maxAmount: "2000.00", creditsPerYuan: 100 };
  expect(readAmount("10", options)).toEqual({ amount: "10.00", credits: 1000 });
  expect(readAmount(" １２．５ ", options)).toEqual({ amount: "12.50", credits: 1250 });
  expect(readAmount("", options)).toEqual({ problem: "" });
  for (const text of ["1.234", "abc", "-5", "1e3", "1,000"]) expect(readAmount(text, options)).toEqual({ problem: "请填写数字，最多两位小数，例如 12.50" });
  for (const text of ["0", "0.99", "2000.01", "99999999"]) expect(readAmount(text, options)).toEqual({ problem: "金额需要在 1.00 到 2000.00 元之间" });
  expect([shortYuan("10.00"), shortYuan("12.50"), shortYuan("100.00")]).toEqual(["¥10", "¥12.50", "¥100"]);
});

test("no clear answer means it may have been done", () => {
  for (const caught of [new TypeError("Failed to fetch"), new SyntaxError("x"), new ApiError("x", 500), new ApiError("请求失败：502", 502), new ApiError("x", 503), new ApiError("x", 504), new ApiError("x", 524)]) {
    expect(isUncertain(caught)).toBe(true);
    expect(reportFailure(caught, "没有保存", "可能已经保存")).toBe("可能已经保存");
  }
  for (const status of [400, 403, 404, 409, 429]) {
    expect(isUncertain(new ApiError("说明", status))).toBe(false);
    expect(reportFailure(new ApiError("说明", status), "没有保存", "可能已经保存")).toBe("说明");
  }
  expect(errorText(new ApiError("请求失败：502", 502), "没有加载出来")).toBe("没有加载出来，请稍后再试"); // 代理返回的网页
  expect(errorText(new ApiError("兑换服务没有配置好", 503, null, { error: "兑换服务没有配置好" }), "没有加载出来")).toBe("兑换服务没有配置好");
});

describe("requests", () => {
  const original = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = original;
  });
  const answer = (reply: () => Promise<Response>): void => {
    globalThis.fetch = reply as unknown as typeof fetch;
  };
  const failureOf = (request: Promise<unknown>): Promise<unknown> => request.then(() => null, (caught: unknown) => caught);
  const message = (caught: unknown): string => (caught as Error).message;
  const html = (status: number) => () => Promise.resolve(new Response("<html>Bad gateway</html>", { status }));
  const json = (body: unknown, status: number) => () => Promise.resolve(new Response(JSON.stringify(body), { status }));

  test("no raw English message reaches a page that shows it as it is", async () => {
    answer(() => Promise.reject(new TypeError("Failed to fetch")));
    const dropped = await failureOf(apiJson("/api/x"));
    expect([message(dropped), isUncertain(dropped), errorText(dropped, "没有加载出来")]).toEqual(["没有收到服务器的答复，请检查网络", true, "没有加载出来：网络连接不上，请检查网络后再试"]);
    answer(html(502));
    const gateway = await failureOf(apiJson("/api/x"));
    expect([message(gateway), isUncertain(gateway), errorText(gateway, "没有加载出来")]).toEqual(["服务器没有正常答复（502），请稍后再试", true, "没有加载出来，请稍后再试"]);
    answer(html(200));
    const page = await failureOf(apiJson("/api/x"));
    expect([message(page), isUncertain(page)]).toEqual(["服务器的答复不完整，请刷新后再看", true]);
    answer(json({ error: "Number must be greater than 0" }, 400));
    expect(message(await failureOf(apiJson("/api/x")))).toBe("提交的内容不正确");
    answer(json({ error: "积分不足", code: "insufficient_funds" }, 402));
    expect(await failureOf(apiJson("/api/x"))).toMatchObject({ message: "积分不足", status: 402, code: "insufficient_funds" });
  });

  test("a generation without an answer may have been submitted", async () => {
    for (const reply of [() => Promise.reject(new TypeError("Failed to fetch")), html(502), html(200), json({ error: "服务器处理失败" }, 500)]) {
      answer(reply);
      expect(message(await failureOf(postGeneration("/api/x", {})))).toContain("可能已经提交");
    }
    for (const [text, status] of [["积分不足", 402], ["还没有可用的模型", 503]] as const) {
      answer(json({ error: text }, status));
      expect(message(await failureOf(postGeneration("/api/x", {})))).toBe(text);
    }
  });
});

test("error messages", () => {
  expect(errorText(new ApiError("SQLITE_BUSY 数据库", 500), "没有保存")).toBe("没有保存，请稍后再试");
  expect(errorText(new ApiError("商户号不能为空", 400), "没有保存")).toBe("商户号不能为空");
  expect(errorText(new ApiError("Number must be greater than or equal to 1", 400), "没有保存")).toBe("提交的内容不正确");
  expect(errorText(new TypeError("Failed to fetch"), "没有保存")).toBe("没有保存：网络连接不上，请检查网络后再试");
  expect(errorText(new Error("当前浏览器不允许自动复制，请手动复制。"), "复制失败")).toBe("当前浏览器不允许自动复制，请手动复制。");
  expect(errorText(new Error("x is not a function"), "没有保存")).toBe("没有保存");
  // 说明自己带着“请重试。”的，后面不再重复
  expect(errorText(new ApiError("SQLITE_BUSY: database is locked", 500), "提交失败，请重试。")).toBe("提交失败，请稍后再试");
  expect(errorText(new TypeError("Failed to fetch"), "重试失败，请稍后再试。")).toBe("重试失败：网络连接不上，请检查网络后再试");
  expect(errorText(new Error("x is not a function"), "提交失败，请重试。")).toBe("提交失败，请重试。");
  expect(errorText("?", "没有保存")).toBe("没有保存");
});
