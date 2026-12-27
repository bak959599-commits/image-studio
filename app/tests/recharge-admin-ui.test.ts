import { describe, expect, test } from "bun:test";
import { afterFailure, canSubmit, confirmBody, editNumber, emptyConfirm } from "../components/admin/recharge/confirm-flow";
import { eventTitles, settingLabels } from "../components/admin/recharge/labels";
import { draftOf, isOtherOrigin, needsNewKey, settingsPatch, settingsProblem } from "../components/admin/recharge/settings-form";
import type { SettingsDraft } from "../components/admin/recharge/settings-form";
import { confirmOrderSchema, updateRechargeSettingsSchema } from "../lib/recharge-schemas";
import { rechargeActionReasons, rechargeInfoReasons } from "../lib/recharge-types";
import type { AdminRechargeSettings } from "../lib/recharge-types";

describe("confirming a payment by hand", () => {
  const filled = { ...emptyConfirm, tradeNo: " 2026122422001 ", merchantOrderNo: " 123 ", note: "备注" };
  const unclear = { code: "cannot_verify", status: 409, text: "平台没有确认" };
  const vouching = { ...afterFailure(filled, unclear), verified: true, password: "secret" };

  test("starts empty and first only asks the platform", () => {
    expect(emptyConfirm.merchantOrderNo).toBe("");
    expect(canSubmit(emptyConfirm)).toBe(false);
    expect(canSubmit(filled)).toBe(true);
    expect(confirmBody(filled)).toEqual({ tradeNo: "2026122422001", merchantOrderNo: "123", note: "备注" });
    expect(confirmBody({ ...filled, verified: true, password: "secret" })).not.toHaveProperty("verifiedOnPlatform");
  });

  test("the second step appears empty, and needs both the box and the password", () => {
    const second = afterFailure({ ...filled, verified: true, password: "left over" }, unclear);
    expect(second).toMatchObject({ step: "vouch", verified: false, password: "", answer: "平台没有确认" });
    expect([canSubmit(second), canSubmit({ ...second, verified: true }), canSubmit({ ...second, password: "x" }), canSubmit(vouching)]).toEqual([false, false, false, true]);
    const body = confirmBody(vouching);
    expect(body).toMatchObject({ verifiedOnPlatform: true, currentPassword: "secret" });
    expect(confirmOrderSchema.safeParse(body).success).toBe(true);
  });

  test("changing either number goes back to the first step", () => {
    for (const change of [{ tradeNo: "1" }, { merchantOrderNo: "1" }]) {
      expect(editNumber(vouching, change)).toMatchObject({ ...change, step: "query", verified: false, password: "", answer: "" });
    }
  });

  test("a new answer has to be read again before vouching", () => {
    expect(afterFailure(vouching, { ...unclear, text: "平台的新答复" })).toMatchObject({ step: "vouch", verified: false, password: "", answer: "平台的新答复" });
  });

  test("a refusal takes the box away and shows the reason", () => {
    for (const code of ["merchant_order_mismatch", "trade_no_is_order_no", "trade_no_other_order", "trade_unpaid", "payment_refused", "platform_mismatch", "trade_no_used", "already_paid", "order_voided", "user_missing"]) {
      expect(afterFailure(vouching, { code, status: 409, text: code })).toMatchObject({ step: "query", verified: false, password: "", answer: code });
    }
  });

  test("without a clear answer it may have been credited: does not look like a refusal, and cannot be sent again", () => {
    for (const form of [filled, vouching]) {
      const after = afterFailure(form, { code: null, status: 502, text: "可能已经入账", uncertain: true });
      expect(after).toMatchObject({ step: form.step, answer: "", problem: "可能已经入账" }); // 平台之前“还没有入账”的答复不能留着
      expect(canSubmit(after)).toBe(false);
    }
  });

  test("a wrong password or a busy server keeps the platform's answer on screen", () => {
    expect(afterFailure(vouching, { code: "password_incorrect", status: 403, text: "密码不对" })).toMatchObject({ step: "vouch", verified: true, password: "", answer: "平台没有确认", problem: "密码不对" });
    expect(afterFailure(vouching, { code: "rate_limited", status: 429, text: "太频繁" })).toMatchObject({ step: "vouch", verified: true, password: "secret", answer: "平台没有确认", problem: "太频繁" });
  });
});

describe("payment settings", () => {
  const saved: AdminRechargeSettings = {
    enabled: false, gatewayUrl: "https://pay.example.test", merchantId: "1001", merchantKeyConfigured: true, signType: "MD5",
    methods: [{ type: "alipay", label: "支付宝", enabled: true }, { type: "wxpay", label: "微信支付", enabled: false }],
    presets: ["10.00", "30.00"], minAmount: "1.00", maxAmount: "2000.00", titleTemplate: "积分充值 {amount} 元", creditsPerYuan: 100,
    notifyUrl: null, returnUrl: null, missing: [], warnings: [], previousAccountOrders: 0, recentSignatureFailures: 0, recentAdmins: [], securityAlerts: [],
  };
  const draft = draftOf(saved);
  const patchOf = (change: Partial<SettingsDraft>) => settingsPatch(saved, { ...draft, ...change });
  const problemOf = (change: Partial<SettingsDraft>) => settingsProblem(saved, { ...draft, ...change });

  test("nothing is submitted when nothing changed, however it is written", () => {
    expect(patchOf({})).toEqual({});
    expect(patchOf({ gatewayUrl: " https://pay.example.test ", minAmount: "1", presets: "30, 10.0 10", merchantKey: "  " })).toEqual({});
    expect(patchOf({ minAmount: "１", maxAmount: "２０００．００", presets: "１０，３０" })).toEqual({}); // 全角
    expect(problemOf({ presets: "１０、２０；３０" })).toBeNull();
  });

  test("only what changed is submitted", () => {
    expect(patchOf({ enabled: true })).toEqual({ enabled: true });
    expect(patchOf({ presets: "50，10" })).toEqual({ presets: ["10.00", "50.00"] });
    expect(patchOf({ merchantKey: "new-key-123" })).toEqual({ merchantKey: "new-key-123" });
    expect(patchOf({ methods: [{ ...saved.methods[0], label: "支付宝 " }, saved.methods[1]] })).toEqual({});
    expect(patchOf({ methods: [saved.methods[0]] })).toEqual({ methods: [saved.methods[0]] });
  });

  test("a new gateway needs the key again", () => {
    expect(needsNewKey(saved, { ...draft, gatewayUrl: "https://other.example.test" })).toBe(true);
    expect(problemOf({ gatewayUrl: "https://other.example.test" })).toMatchObject({ field: "merchantKey" });
    expect(problemOf({ gatewayUrl: "https://other.example.test", merchantKey: "new-key-123" })).toBeNull();
  });

  test("the checks agree with the server's", () => {
    const method = saved.methods[0];
    const cases: Array<[change: Partial<SettingsDraft>, valid: boolean]> = [
      [{ merchantId: "a_b-9" }, true], [{ merchantId: "商户" }, false], [{ merchantId: "x".repeat(65) }, false],
      [{ merchantKey: "12345678" }, true], [{ merchantKey: "1234567" }, false], [{ merchantKey: "has space1" }, false], [{ merchantKey: "中文密钥中文密钥" }, false], [{ merchantKey: "x".repeat(257) }, false],
      [{ methods: [{ ...method, type: "usdt.trc20" }] }, true], [{ methods: [{ ...method, type: ".bad" }] }, false], [{ methods: [{ ...method, label: "" }] }, false],
      [{ methods: [{ ...method, label: "字".repeat(21) }] }, false], [{ methods: [method, method] }, false], [{ methods: [] }, false],
      [{ methods: Array.from({ length: 11 }, (_, index) => ({ ...method, type: `m${index}` })) }, false],
      [{ minAmount: "0" }, false], [{ minAmount: "1.234" }, false], [{ maxAmount: "100000" }, true], [{ maxAmount: "100000.01" }, false], [{ maxAmount: "" }, false],
      [{ presets: "" }, true], [{ presets: "10 abc" }, false], [{ presets: Array.from({ length: 13 }, (_, index) => index + 1).join(",") }, false],
      [{ titleTemplate: "{site} {credits} {unit}" }, true], [{ titleTemplate: "{oops}" }, false], [{ titleTemplate: " " }, false], [{ titleTemplate: "字".repeat(61) }, false],
    ];
    for (const [change, valid] of cases) {
      const problem = problemOf(change);
      expect([JSON.stringify(change).slice(0, 60), problem === null]).toEqual([JSON.stringify(change).slice(0, 60), valid]);
      expect(problem === null || problem.field === Object.keys(change)[0]).toBe(true);
      expect(updateRechargeSettingsSchema.safeParse(patchOf(change)).success).toBe(valid);
    }
  });

  test("checks the server makes when it merges the settings", () => {
    expect(problemOf({ minAmount: "3000" })).toMatchObject({ field: "minAmount", text: "最小金额不能大于最大金额" });
    expect(problemOf({ minAmount: "20" })).toMatchObject({ field: "presets" });
    for (const gatewayUrl of ["pay.example.test", "ftp://pay.example.test", "https://a:b@pay.example.test", "https://pay.example.test/?a=1", "https://pay.example.test/#x"]) {
      expect(problemOf({ gatewayUrl, merchantKey: "new-key-123" })).toMatchObject({ field: "gatewayUrl" });
    }
  });

  test("where the payment notices go", () => {
    expect(isOtherOrigin("https://img.example.test/api/pay/notify", "https://img.example.test")).toBe(false);
    expect(isOtherOrigin("http://img.example.test/api/pay/notify", "https://img.example.test")).toBe(true);
    expect(isOtherOrigin("https://img.example.test/api/pay/notify", "http://localhost:3000")).toBe(true);
  });
});

test("every kind of notice and setting has a name", () => {
  for (const reason of [...rechargeActionReasons, ...rechargeInfoReasons]) expect(eventTitles[reason]).toBeTruthy();
  for (const field of Object.keys(updateRechargeSettingsSchema.shape)) expect(field === "currentPassword" || field in settingLabels).toBe(true);
});
