import { describe, expect, test } from "bun:test";
import { ApiError } from "../components/client-api";
import { confirmWithPassword } from "../components/password-flow";
import { keepDraft, orderNoIn, updateMany, userPatch } from "../components/admin/user-changes";
import type { PublicUser } from "../lib/types";

const refusal = (code: string | null, status = 403): ApiError => new ApiError(`原因 ${code ?? status}`, status, code);

/** 依次给出每次请求的结果和每次询问的回答，记下实际发生了什么 */
function script(results: Array<string | ApiError>, passwords: Array<string | null> = []) {
  const log: string[] = [];
  return {
    log,
    send: async (password?: string) => {
      log.push(`send ${password ?? "-"}`);
      const result = results.shift();
      if (result instanceof ApiError) throw result;
      return result;
    },
    ask: async (problem: string) => {
      log.push(`ask ${problem}`);
      return passwords.shift() ?? null;
    },
  };
}

describe("confirming with the login password", () => {
  test("never asks when the server does not require it", async () => {
    const { ask, log, send } = script(["ok"]);
    expect(await confirmWithPassword(send, ask)).toEqual({ value: "ok" });
    expect(log).toEqual(["send -"]);
  });

  test("asks, resends the same request, and lets a wrong password be corrected", async () => {
    const { ask, log, send } = script([refusal("password_required"), refusal("password_incorrect"), "ok"], ["wrong", "right"]);
    expect(await confirmWithPassword(send, ask)).toEqual({ value: "ok" });
    expect(log).toEqual(["send -", "ask ", "send wrong", "ask 原因 password_incorrect", "send right"]);
  });

  test("canceling sends nothing more", async () => {
    const { ask, log, send } = script([refusal("password_required")], [null]);
    expect(await confirmWithPassword(send, ask)).toBeNull();
    expect(log).toEqual(["send -", "ask "]);
  });

  test("a busy server can be tried again; it is not a wrong password", async () => {
    const { ask, log, send } = script([refusal("password_required"), refusal(null, 429), "ok"], ["right", "right"]);
    expect(await confirmWithPassword(send, ask)).toEqual({ value: "ok" });
    expect(log[3]).toBe("ask 原因 429");
  });

  test("anything else ends it, including a login that is gone", async () => {
    for (const problem of [refusal("password_locked", 401), refusal("login_required", 401), refusal("admin_too_new"), refusal("forbidden"), refusal("invalid_settings", 400)]) {
      const { ask, log, send } = script([refusal("password_required"), problem], ["x", "y"]);
      expect(await confirmWithPassword(send, ask).catch((caught: unknown) => caught)).toBe(problem);
      expect(log).toEqual(["send -", "ask ", "send x"]);
    }
    const { ask, log, send } = script([refusal("admin_too_new")]);
    expect(await confirmWithPassword(send, ask).catch((caught: ApiError) => caught.code)).toBe("admin_too_new");
    expect(log).toEqual(["send -"]);
  });

  test("operations that always need it ask first", async () => {
    const { ask, log, send } = script(["ok"], ["right"]);
    await confirmWithPassword(send, ask, { askFirst: true });
    expect(log).toEqual(["ask ", "send right"]);
  });
});

describe("updating many accounts", () => {
  /** 名字以 A 开头的是管理员 */
  function batch(users: string[], { password = "right", special = {} }: { password?: string | null; special?: Record<string, ApiError> } = {}) {
    const log: string[] = [];
    let running = 0;
    const result = updateMany(
      users,
      async (user, currentPassword) => {
        running += 1;
        expect(running).toBe(1); // 一个接一个，不能同时
        log.push(currentPassword === undefined ? user : `${user}+${currentPassword}`);
        await Promise.resolve();
        running -= 1;
        if (special[user] && (currentPassword !== undefined || !user.startsWith("A"))) throw special[user];
        if (user.startsWith("A") && currentPassword === undefined) throw refusal("password_required");
        if (user.startsWith("A") && currentPassword !== "right") throw refusal("password_incorrect");
      },
      async (count) => {
        log.push(`ask ${count}`);
        return password;
      },
    );
    return result.then((value) => ({ ...value, failed: value.failed.map(({ user }) => user), log }));
  }

  test("asks once for all administrators, after the members", async () => {
    const { done, log, skipped } = await batch(["m1", "A1", "m2", "A2"]);
    expect(log).toEqual(["m1", "A1", "m2", "A2", "ask 2", "A1+right", "A2+right"]);
    expect([done, skipped]).toEqual([["m1", "m2", "A1", "A2"], []]);
  });

  test("does not ask when only members are selected", async () => {
    expect((await batch(["m1", "m2"])).log).toEqual(["m1", "m2"]);
  });

  test("stops at the first wrong password", async () => {
    const { done, log, skipped, stoppedBy } = await batch(["A1", "m1", "A2", "A3"], { password: "wrong" });
    expect(log.slice(-1)).toEqual(["A1+wrong"]);
    expect([done, skipped]).toEqual([["m1"], ["A1", "A2", "A3"]]);
    expect((stoppedBy as ApiError).code).toBe("password_incorrect");
  });

  test("canceling leaves the administrators alone", async () => {
    const { done, skipped, stoppedBy } = await batch(["A1", "m1"], { password: null });
    expect([done, skipped, stoppedBy]).toEqual([["m1"], ["A1"], null]);
  });

  test("other failures do not stop the rest; a lost login does", async () => {
    const other = await batch(["m1", "m2", "m3"], { special: { m2: refusal("account_conflict", 409) } });
    expect([other.done, other.failed, other.skipped]).toEqual([["m1", "m3"], ["m2"], []]);
    const lost = await batch(["A1", "m1", "m2"], { special: { m1: refusal("login_required", 401) } });
    expect([lost.done, lost.skipped]).toEqual([[], ["A1", "m1", "m2"]]);
  });
});

describe("saving one account", () => {
  const saved: Pick<PublicUser, "name" | "role" | "status" | "groupId" | "quotaOverride" | "creditBalance"> = { name: "小明", role: "member", status: "active", groupId: "g1", quotaOverride: null, creditBalance: 5 };

  test("only the fields that were changed are submitted", () => {
    expect(userPatch(saved, saved)).toEqual({});
    expect(userPatch(saved, { ...saved, name: "小红", quotaOverride: 10 })).toEqual({ name: "小红", monthlyQuota: 10 });
    expect(userPatch({ ...saved, quotaOverride: 10 }, saved)).toEqual({ monthlyQuota: null });
  });

  test("changing the status keeps other unsaved edits, and does not submit them", () => {
    const draft = { ...saved, role: "admin" as const, quotaOverride: 10 };
    const after = keepDraft(saved, draft, { ...saved, status: "disabled" as const, creditBalance: 6 }, { status: "disabled" });
    expect(after).toEqual({ ...saved, status: "disabled", role: "admin", quotaOverride: 10, creditBalance: 6 });
  });

  test("what was submitted follows the server", () => {
    const draft = { ...saved, name: " 小红 ", quotaOverride: 10 };
    expect(keepDraft(saved, draft, { ...saved, name: "小红", quotaOverride: 10 }, { name: " 小红 ", monthlyQuota: 10 })).toEqual({ ...saved, name: "小红", quotaOverride: 10 });
  });
});

test("the order number in a note", () => {
  const [a, b] = ["20261224133255843787606914300798", "20261224133255843787606914300799"];
  expect(orderNoIn(`退款扣回，订单号${a}。`)).toBe(a);
  expect(orderNoIn(`${a} ${a}`)).toBe(a);
  expect(orderNoIn(`${a} 和 ${b}`)).toBeNull();
  expect(orderNoIn(`${a}1`)).toBeNull();
  expect(orderNoIn("活动赠送")).toBeNull();
});
