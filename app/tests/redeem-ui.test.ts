import { describe, expect, test } from "bun:test";
import { topUpLabel } from "../components/account-context";
import { actionBody, actionResult, isPermanent, logActions, lostActionText, totalText } from "../components/admin/redeem/actions";
import { defaultChoice, exportBody, previewOf, readExport, scopeText, unusableFilter, unusableText } from "../components/admin/redeem/export";
import { batchTotal, draftOfKey, draftOfSettings, expiryTime, generateProblem, keyPatch, keyProblem, keyUsage, readIps, readKey, redeemSettingsPatch, redeemSettingsProblem, wholeNumber } from "../components/admin/redeem/forms";
import { alertText, callLabels, callResult, codeStatus, confirmLabels, historyLabels, logLabels, sourceLabels, statusLabel } from "../components/admin/redeem/labels";
import { canResubmit, confirmOf, hiddenLines, kindsToConfirm, lineText, readProblems, startReview, toggleKind } from "../components/admin/redeem/manual-flow";
import { ApiError, isUncertain } from "../components/client-api";
import { describeRedeemFailure, shopHost } from "../components/recharge/redeem-flow";
import { addCodesSchema, changeCodesSchema, createKeySchema, exportCodesSchema, generateCodesSchema, updateKeySchema, updateRedeemSettingsSchema } from "../lib/redeem-schemas";
import { redeemCodeStatuses, redeemConfirmKinds, redeemLogActions, redeemSources } from "../lib/redeem-types";
import type { AdminRedeemSettings, RedeemKey } from "../lib/redeem-types";

describe("redeeming a card", () => {
  test("an already redeemed card is good news, not a failure", () => {
    expect(describeRedeemFailure(new ApiError("这张卡密你已经兑换过，到账 1000 积分", 409, "already_redeemed"))).toEqual({ kind: "already", text: "这张卡密你已经兑换过，到账 1000 积分" });
  });

  test("the server's words are kept, whatever the reason", () => {
    for (const [status, code] of [[400, "redeem_format"], [400, "redeem_invalid"], [400, "redeem_expired"], [403, "redeem_disabled"], [429, "too_many_failures"], [429, null]] as const) {
      expect(describeRedeemFailure(new ApiError("服务端的说明", status, code))).toEqual({ kind: "failed", text: "服务端的说明" });
    }
  });

  test("no answer means it may have worked: the same card can be submitted again", () => {
    for (const caught of [new TypeError("Failed to fetch"), new ApiError("x", 500), new ApiError("请求失败：502", 502)]) {
      const outcome = describeRedeemFailure(caught);
      expect(outcome.kind).toBe("unknown");
      expect(outcome.text).toContain("可能已经到账");
      expect(outcome.text).toContain("可以用同一张卡密再提交一次");
    }
  });

  test("only web addresses become a link", () => {
    expect(shopHost("https://shop.example.com:8443/abc?x=1")).toBe("shop.example.com:8443");
    for (const address of [null, "", "javascript:alert(1)", "ftp://a.test", "shop.example.com"]) expect(shopHost(address)).toBeNull();
  });

  test("the entry appears when either way is open", () => {
    expect([[true, true], [true, false], [false, true], [false, false]].map(([rechargeEnabled, redeemEnabled]) => topUpLabel({ rechargeEnabled, redeemEnabled }))).toEqual(["充值", "充值", "兑换卡密", null]);
  });
});

describe("taking codes out", () => {
  const filter = { kind: "filter" as const, filters: { status: "", source: "generated", batchId: "", exported: "" }, search: "", label: "" };

  test("asks for nothing special by default, so the server gives only usable codes that are not out yet", () => {
    expect(exportBody({ kind: "batch", batchId: "rdb_1", label: "" }, defaultChoice)).toEqual({ format: "text", batchId: "rdb_1" });
    expect(exportBody(filter, defaultChoice)).toEqual({ format: "text", source: "generated" });
    const parsed = exportCodesSchema.parse(exportBody(filter, defaultChoice));
    expect([parsed.status, parsed.exported]).toEqual(["active", false]);
  });

  test("more is included only when chosen", () => {
    const body = exportBody({ ...filter, search: "RXDMX" }, { format: "csv", withAll: true, withExported: true });
    expect(body).toEqual({ format: "csv", source: "generated", q: "RXDMX", status: "", exported: "" });
    const parsed = exportCodesSchema.parse(body);
    expect([parsed.status, parsed.exported]).toEqual([null, null]);
  });

  test("a filter chosen by the administrator is respected", () => {
    expect(exportBody({ ...filter, filters: { status: "expired", exported: "yes" } }, defaultChoice)).toEqual({ format: "text", status: "expired", exported: "yes" });
  });

  test("selected codes, and one of the earlier exports", () => {
    const codes = [{ id: "a", status: "active" as const, isOut: true }, { id: "b", status: "voided" as const, isOut: false }, { id: "c", status: "expired" as const, isOut: false }, { id: "d", status: "expired" as const, isOut: false }];
    expect(exportBody({ kind: "ids", codes, label: "" }, defaultChoice)).toEqual({ format: "text", ids: ["a"] }); // 兑换不了的默认不取
    expect(exportBody({ kind: "ids", codes, label: "" }, { ...defaultChoice, withAll: true })).toEqual({ format: "text", ids: ["a", "b", "c", "d"] });
    expect([unusableText(codes), unusableText([codes[0]])]).toEqual(["1 张已作废、2 张已过期", ""]);
  });

  test("a list filtered to unusable codes needs a warning, and stays within the filter", () => {
    const by = (filters: Record<string, string>) => ({ kind: "filter" as const, filters, search: "", label: "" });
    expect([by({}), by({ status: "active" }), by({ status: "" }), by({ status: "不认识" }), { kind: "batch" as const, batchId: "b", label: "" }].map(unusableFilter)).toEqual(["", "", "", "", ""]);
    expect(["used", "disabled", "voided", "expired"].map((status) => unusableFilter(by({ status })))).toEqual(["已用完", "已停用", "已作废", "已过期"]);
    const [none, all, out, both] = [[false, false], [true, false], [false, true], [true, true]].map(([withAll, withExported]) => ({ withAll, withExported }));
    expect([none, all, out, both].map((ticked) => scopeText(by({}), ticked))).toEqual(["这次导出：可用、还没有交出过的卡密。", "这次导出：所有状态、还没有交出过的卡密。", "这次导出：可用的卡密，包括已经交出过的。", "这次导出：所有状态的卡密，包括已经交出过的。"]);
    expect([none, all, both].map((ticked) => scopeText(by({ status: "voided" }), ticked))).toEqual(["这次导出：已作废、还没有交出过的卡密。", "这次导出：已作废、还没有交出过的卡密。", "这次导出：已作废的卡密，包括已经交出过的。"]);
    expect(scopeText(by({ exported: "yes" }), none)).toBe("这次导出：可用、已经交出过的卡密。");
    expect(scopeText(by({ exported: "no" }), none)).toBe("这次导出：可用、还没有交出过的卡密。");
    expect(exportBody(by({ status: "voided" }), { ...defaultChoice, withAll: true })).toEqual({ format: "text", status: "voided" }); // 不能变成全部状态
    expect(exportBody(by({ source: "api" }), { ...defaultChoice, withAll: true })).toEqual({ format: "text", source: "api", status: "" });
  });

  test("a web page instead of the file counts as no clear answer", async () => {
    const caught = await readExport(new Response("<html>Just a moment...</html>", { headers: { "Content-Type": "text/html" } }), "text").catch((error: unknown) => error);
    expect(isUncertain(caught)).toBe(true);
    expect(exportBody({ kind: "again", exportId: "rdl_1", label: "" }, defaultChoice)).toEqual({ format: "text", exportId: "rdl_1" });
    expect(exportBody({ kind: "again", exportId: "rdl_1", label: "" }, { ...defaultChoice, withAll: true })).toEqual({ format: "text", exportId: "rdl_1", status: "" });
  });

  test("reads the file and keeps the mark Excel needs", async () => {
    const headers = { "X-Export-Id": "rdl_1", "X-Total-Count": "2", "X-Skipped-Count": "1", "Content-Disposition": 'attachment; filename="redeem-codes-2026-12-25.csv"' };
    const file = await readExport(new Response("\uFEFF卡密,积分,状态\r\nA,1,可用\r\n", { headers }), "csv");
    expect(file).toMatchObject({ exportId: "rdl_1", count: 2, skipped: 1, fileName: "redeem-codes-2026-12-25.csv" });
    expect(file.content.startsWith("\uFEFF")).toBe(true);
    expect(previewOf(file.content)).toEqual({ text: "卡密,积分,状态\nA,1,可用", cut: false });
    expect(previewOf("x\n".repeat(600)).cut).toBe(true);
  });
});

describe("adding codes by hand", () => {
  const found = readProblems("needs_confirmation", { error: "有 3 行需要确认", counts: { weak: 2, unclear: 1 }, problems: [{ line: 1, kind: "weak", message: "太短" }] });
  if (!found) throw new Error("没有读出问题");

  test("other errors are not about lines", () => {
    expect(readProblems("too_many_codes", {})).toBeNull();
    expect(readProblems(null, null)).toBeNull();
  });

  test("each kind has to be accepted separately, and none is at first", () => {
    let review = startReview(found, null);
    expect([kindsToConfirm(review), review.ticked, canResubmit(review), confirmOf(review)]).toEqual([["unclear", "weak"], [], false, []]);
    review = toggleKind(review, "weak");
    expect(canResubmit(review)).toBe(false);
    review = toggleKind(review, "unclear");
    expect([canResubmit(review), confirmOf(review)]).toEqual([true, ["weak", "unclear"]]);
    expect(canResubmit(toggleKind(review, "weak"))).toBe(false);
    expect(addCodesSchema.parse({ text: "A", confirm: confirmOf(review) }).confirm).toEqual(["weak", "unclear"]);
  });

  test("what was accepted before is sent again when only the rest comes back", () => {
    const first = toggleKind(toggleKind(startReview(found, null), "weak"), "unclear");
    const rest = startReview({ error: "", problems: [], counts: { reused: 1 }, mustFix: false }, first);
    expect([kindsToConfirm(rest), canResubmit(rest)]).toEqual([["reused"], false]);
    expect(confirmOf(toggleKind(rest, "reused"))).toEqual(["weak", "unclear", "reused"]);
  });

  test("lines that must be fixed cannot be accepted", () => {
    const review = startReview(readProblems("invalid_lines", { error: "有 1 行不行", counts: { exists: 1, weak: 1 }, problems: [] }) ?? found, null);
    expect([review.mustFix, kindsToConfirm(review), canResubmit(review)]).toEqual([true, [], false]);
  });

  test("lines that must be fixed come first", () => {
    const mixed = readProblems("invalid_lines", { error: "", counts: {}, problems: [{ line: 1, kind: "weak", message: "" }, { line: 2, kind: "exists", message: "" }, { line: 3, kind: "unclear", message: "" }, { line: 4, kind: "format", message: "" }] });
    expect(mixed?.problems.map(({ line }) => line)).toEqual([2, 4, 1, 3]);
  });

  test("says how many lines of a kind are not listed", () => {
    const problems = Array.from({ length: 100 }, (_, index) => ({ line: index + 1, kind: index < 99 ? ("weak" as const) : ("unclear" as const), message: "" }));
    const found = { error: "", problems, counts: { weak: 150, unclear: 1 } };
    expect([hiddenLines(found, "weak"), hiddenLines(found, "unclear"), hiddenLines(found, "reused")]).toEqual([51, 0, 0]);
  });

  test("finds the line a problem is about", () => {
    expect([lineText("a,1\r\n b,2 \n\nd", 2), lineText("a\nb", 9)]).toEqual(["b,2", ""]);
  });
});

describe("acting on codes", () => {
  const batch = { kind: "batch" as const, batchId: "rdb_1", label: "" };
  const key = { kind: "key" as const, keyId: "k1", label: "" };
  const ids = { kind: "ids" as const, ids: ["a"], label: "" };

  test("exactly one target is sent, and a start time only with a key", () => {
    const since = "2026-12-25T00:00:00.000Z";
    for (const target of [batch, key, ids]) {
      for (const action of ["disable", "enable", "void", "delete"] as const) {
        const body = actionBody(action, target, { reason: " 核实中 ", since });
        expect(changeCodesSchema.safeParse(body).success).toBe(true);
        expect(body.reason).toBe("核实中");
        expect("since" in body).toBe(target.kind === "key");
      }
    }
  });

  test("says how many there are, not how many will be changed", () => {
    expect(totalText(12)).toContain("一共有 12 张。不适用的会跳过");
    expect(totalText(null)).toContain("正在数");
  });

  test("where to look when no answer came back", () => {
    expect(lostActionText("disable", key)).toContain("“停用”里找标着密钥 k1 的最新一条");
    expect(lostActionText("void", batch)).toContain("这个批次最新的一条");
    expect(Object.values(logActions)).toEqual(["disabled", "enabled", "voided", "deleted"]);
  });

  test("skipped codes are explained", () => {
    expect(actionResult("void", "ids", { changed: 1, skipped: 0 })).toBe("已作废 1 张。");
    expect(actionResult("enable", "batch", { changed: 3, skipped: 2 })).toContain("跳过 2 张：单独停用的不会随批次恢复");
    expect(actionResult("enable", "key", { changed: 3, skipped: 2 })).toContain("按批次停用的和单独停用的不会随密钥恢复");
    expect([isPermanent("void"), isPermanent("delete"), isPermanent("disable"), isPermanent("enable")]).toEqual([true, true, false, false]);
  });
});

describe("forms", () => {
  const limits = { maxQuantity: 500, maxCreditsPerCode: 100_000 };
  const draft = { credits: "1000", quantity: "2", maxUses: "1", prefix: "", expiry: "", expiryCustom: "" };
  const now = Date.parse("2026-12-25T00:00:00Z");

  test("whole numbers", () => {
    expect(["1", " １０ ", "0", "-1", "1.5", "", "1e3", "007"].map(wholeNumber)).toEqual([1, 10, null, null, null, null, null, null]);
  });

  test("expiry", () => {
    expect(expiryTime("", "", now)).toBeNull();
    expect(expiryTime("30", "", now)).toBe("2027-01-24T00:00:00.000Z");
    expect(expiryTime("custom", "2027-01-31T23:59", now)).toBe(new Date(2027, 0, 31, 23, 59).toISOString());
    expect(expiryTime("custom", "", now)).toBe(undefined);
  });

  test("generation limits agree with the server", () => {
    expect([generateProblem(draft, limits, "积分", now), batchTotal(draft), batchTotal({ ...draft, quantity: "" })]).toEqual([null, 2000, null]);
    for (const change of [{ credits: "0" }, { credits: "100001" }, { quantity: "501" }, { quantity: "1.5" }, { maxUses: "100001" }, { prefix: "中文" }, { prefix: "ABCDEFGHIJK" }, { credits: "100000", quantity: "500", maxUses: "21" }, { expiry: "custom", expiryCustom: "2020-01-01T00:00" }]) {
      expect([JSON.stringify(change), generateProblem({ ...draft, ...change }, limits, "积分", now) !== null]).toEqual([JSON.stringify(change), true]);
    }
    expect(generateCodesSchema.safeParse({ credits: 1000, quantity: 2, maxUses: 1, expiresAt: expiryTime("30", "", now), note: "", prefix: "vip" }).success).toBe(true);
  });

  const key: RedeemKey = {
    id: "k1", name: "发卡平台", enabled: true, creatorActive: true, allowedIps: ["203.0.113.7"], dailyCredits: 1500, maxCreditsPerCall: 1000, issuedLast24h: { codes: 1, credits: 1000 }, issuedTotal: { codes: 1, credits: 1000 },
    callsLast24h: { total: 3, refused: 1 }, lastUsedAt: null, lastUsedIp: null, createdAt: "", createdBy: "", createdByEmail: "",
  };

  test("keys: only what changed is submitted", () => {
    const same = readKey(draftOfKey(key));
    if (!same) throw new Error("读不出原来的内容");
    expect(keyPatch(key, same)).toEqual({});
    const lower = readKey({ ...draftOfKey(key), dailyCredits: "1200", allowedIps: "" });
    expect(lower && keyPatch(key, lower)).toEqual({ dailyCredits: 1200, allowedIps: [] });
    expect(updateKeySchema.safeParse(lower && keyPatch(key, lower)).success).toBe(true);
  });

  test("keys: addresses and limits", () => {
    expect(readIps("203.0.113.7, 198.51.100.0/24\n203.0.113.7、2001:db8::/32")).toEqual(["203.0.113.7", "198.51.100.0/24", "2001:db8::/32"]);
    const good = { name: "a", dailyCredits: "10000", maxCreditsPerCall: "1000", allowedIps: "203.0.113.7 2001:db8::/32" };
    expect([keyProblem(good), createKeySchema.safeParse(readKey(good)).success]).toEqual([null, true]);
    for (const change of [{ maxCreditsPerCall: "10001" }, { dailyCredits: "0" }, { allowedIps: "example.com" }, { allowedIps: Array.from({ length: 21 }, (_, index) => `203.0.113.${index}`).join(" ") }, { dailyCredits: "1000000001" }]) {
      expect([keyProblem({ ...good, ...change }) !== null, readKey({ ...good, ...change })]).toEqual([true, null]);
    }
    expect(readKey({ ...good, name: " " })).toBeNull();
  });

  test("keys: when to draw attention", () => {
    expect(keyUsage(key)).toEqual({ nearLimit: false, manyRefused: false });
    expect(keyUsage({ ...key, issuedLast24h: { codes: 1, credits: 1200 }, callsLast24h: { total: 10, refused: 5 } })).toEqual({ nearLimit: true, manyRefused: true });
  });

  const saved: AdminRedeemSettings = { enabled: true, purchaseUrl: "https://shop.example.com/abc", description: "说明\n第二行", maxQuantity: 500, maxCreditsPerCode: 100_000, alerts: [] };

  test("settings: only what changed is submitted", () => {
    const same = draftOfSettings(saved);
    expect(redeemSettingsPatch(saved, same)).toEqual({});
    expect(redeemSettingsPatch(saved, { ...same, purchaseUrl: "", maxQuantity: "10" })).toEqual({ purchaseUrl: "", maxQuantity: 10 });
    expect(updateRedeemSettingsSchema.safeParse(redeemSettingsPatch(saved, { ...same, enabled: false })).success).toBe(true);
  });

  test("settings: mistakes are named", () => {
    const same = draftOfSettings(saved);
    expect(redeemSettingsProblem(same)).toBeNull();
    expect(redeemSettingsProblem({ ...same, purchaseUrl: "" })).toBeNull();
    for (const purchaseUrl of ["shop.example.com", "javascript:alert(1)", "https://a:b@shop.example.com"]) expect(redeemSettingsProblem({ ...same, purchaseUrl })?.field).toBe("purchaseUrl");
    for (const maxQuantity of ["0", "5001", ""]) expect(redeemSettingsProblem({ ...same, maxQuantity })?.field).toBe("maxQuantity");
    expect(redeemSettingsProblem({ ...same, maxCreditsPerCode: "10000001" })?.field).toBe("maxCreditsPerCode");
  });
});

test("everything the server can return has a name", () => {
  for (const status of redeemCodeStatuses) expect(codeStatus[status].label).toBeTruthy();
  for (const source of redeemSources) expect(sourceLabels[source]).toBeTruthy();
  for (const action of redeemLogActions) expect(logLabels[action]).toBeTruthy();
  for (const kind of redeemConfirmKinds) expect(confirmLabels("灵石")[kind].accept).toBeTruthy();
  expect(Object.keys(historyLabels)).toEqual(["disabled", "enabled", "voided", "deleted"]);
  expect(Object.keys(callLabels)).toEqual(["issue", "replay", "query", "void"]);
  expect([callResult({ error: null, status: 201 }), callResult({ error: "daily_limit_exceeded", status: 403 }), callResult({ error: "new_code", status: 400 })]).toEqual(["成功", "超过每日上限（403）", "new_code（400）"]);
  expect([statusLabel({ status: "disabled", disabledScope: "key" }), statusLabel({ status: "active", disabledScope: null })]).toEqual(["随密钥停用", "可用"]);
  for (const kind of ["guessing", "key_limit", "key_ip", "key_unknown", "key_replay", "key_created"] as const) expect(alertText({ kind, keyName: "发卡平台", createdBy: "a@example.test", count: 3, at: "" })).toBeTruthy();
});
