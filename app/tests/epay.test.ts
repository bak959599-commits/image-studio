import { describe, expect, test } from "bun:test";
import { canQueryGateway, epay, md5Sign, md5Verify, signContent } from "../lib/epay";
import type { EpayAccount } from "../lib/epay";
import { creditsForFen, formatFen, parseGatewayAmount, parseYuan } from "../lib/money";
import { creditsPerYuan, formatYuan } from "../lib/pricing";
import { callbackUrls, normalizeGatewayUrl, renderOrderTitle } from "../lib/recharge-settings";
import { makeSign } from "../scripts/mock-epay-gateway.mjs";

const account: EpayAccount = { gatewayUrl: "https://pay.example.com", merchantId: "1001", merchantKey: "mock-epay-key-0123456789abcdef", signType: "MD5" };

describe("signature", () => {
  // 参数、待签名字符串和密钥来自公开的易支付签名规范（specification-24w.pages.dev/open-payment/signature）；
  // 规范没有给出结果，MD5 由 md5sum 对同一个字符串计算。
  test("matches the published example", () => {
    const params: Array<[string, string]> = [
      ["pid", "1000"], ["type", "alipay"], ["out_trade_no", "ORDER202606140001"], ["name", "Test"], ["money", "9.90"],
      ["notify_url", "https://merchant.example.com/notify"], ["return_url", "https://merchant.example.com/return"], ["sign_type", "MD5"],
    ];
    expect(signContent(params)).toBe(
      "money=9.90&name=Test&notify_url=https://merchant.example.com/notify&out_trade_no=ORDER202606140001&pid=1000&return_url=https://merchant.example.com/return&type=alipay",
    );
    expect(md5Sign(params, "abc123")).toBe("8c79af812bfc2983b4eb9e2a5cb6fa9b");
    expect(md5Sign([...params].reverse(), "abc123")).toBe("8c79af812bfc2983b4eb9e2a5cb6fa9b");
  });

  // 以下两个结果由 Python hashlib 计算，不经过本项目的代码
  test("signs Chinese and special characters without URL encoding", () => {
    expect(md5Sign([
      ["pid", "1001"], ["type", "wxpay"], ["out_trade_no", "20261224010203123456789012345678"], ["money", "1.00"], ["name", "积分充值 1.00 元"],
      ["notify_url", "https://img.example.com/api/pay/notify"], ["return_url", "https://img.example.com/api/pay/return"],
    ], account.merchantKey)).toBe("f8f222ab5593f7e4bf8da58ddb4d6571");
    expect(md5Sign([
      ["type", "alipay"], ["trade_status", "TRADE_SUCCESS"], ["trade_no", "2"], ["param", "0"], ["pid", "1001"], ["out_trade_no", "1"],
      ["name", "a+b c%26d~/?:@é🎨"], ["money", "10"],
    ], "k_-0123456789ABCDEF")).toBe("9eee2d6e94702f0613a5d36b49ef47cd");
  });

  test("ignores sign, sign_type and empty values, but keeps 0", () => {
    const base: Array<[string, string]> = [["b", "2"], ["a", "1"], ["zero", "0"]];
    expect(signContent([...base, ["param", ""], ["sign", "x"], ["sign_type", "MD5"]])).toBe("a=1&b=2&zero=0");
  });

  test("sorts by byte order like the gateway, including upper case and underscores", () => {
    const params = { out_trade_no: "1", outer: "2", Zeta: "3", a_b: "4", ab: "5" };
    expect(signContent(Object.entries(params))).toBe("Zeta=3&a_b=4&ab=5&out_trade_no=1&outer=2");
    expect(md5Sign(Object.entries(params), "k")).toBe(makeSign(params, "k"));
  });

  test("refuses parameters whose signed text would be ambiguous", () => {
    expect(signContent([["name", "a&trade_status=TRADE_SUCCESS"]])).toBeNull();
    expect(signContent([["a=1&b", "2"]])).toBeNull();
    expect(() => md5Sign([["name", "a&b"]], "k")).toThrow("无法签名");
    expect(() => md5Sign([["name", "a"]], "")).toThrow("无法签名");
  });
});

describe("verification", () => {
  const key = account.merchantKey;
  const params = { pid: "1001", trade_no: "T1", out_trade_no: "1", type: "alipay", name: "积分", money: "10", trade_status: "TRADE_SUCCESS" };
  const signed = (extra = {}, sign = makeSign({ ...params, ...extra }, key)) => new URLSearchParams({ ...params, ...extra, sign, sign_type: "MD5" });

  test("accepts what the gateway signs, in any order and letter case", () => {
    expect(md5Verify(signed(), key)).toBe(true);
    expect(md5Verify(new URLSearchParams([...signed()].reverse()), key)).toBe(true);
    expect(md5Verify(signed({}, makeSign(params, key).toUpperCase()), key)).toBe(true);
    expect(md5Verify(signed({ param: "" }), key)).toBe(true);
    // 平台多带的参数也参与签名
    expect(md5Verify(signed({ api_trade_no: "4200001" }), key)).toBe(true);
  });

  test("rejects changed, missing, repeated and malformed input", () => {
    for (const [name, value] of Object.entries({ money: "100", trade_status: "TRADE_CLOSED", out_trade_no: "2", pid: "1002" })) {
      const changed = signed();
      changed.set(name, value);
      expect(md5Verify(changed, key)).toBe(false);
    }
    const added = signed();
    added.set("extra", "1");
    expect(md5Verify(added, key)).toBe(false);
    const repeated = signed();
    repeated.append("money", "10");
    expect(md5Verify(repeated, key)).toBe(false);
    // 即使签名把两个同名参数都算了进去：取哪一个没有约定，仍然拒绝
    const both: Array<[string, string]> = [...Object.entries(params), ["money", "1000"]];
    expect(md5Verify(new URLSearchParams([...both, ["sign", md5Sign(both, key)]]), key)).toBe(false);
    for (const sign of ["", "0", "x".repeat(32), makeSign(params, key).slice(0, 31), `${makeSign(params, key)}0`, makeSign(params, "other")]) {
      expect(md5Verify(signed({}, sign), key)).toBe(false);
    }
    const missing = signed();
    missing.delete("sign");
    expect(md5Verify(missing, key)).toBe(false);
    const rsa = signed();
    rsa.set("sign_type", "RSA");
    expect(md5Verify(rsa, key)).toBe(false);
  });

  test("an unset key never verifies, even with a matching signature", () => {
    expect(md5Verify(signed({}, makeSign(params, "")), "")).toBe(false);
  });

  test("our own payment link cannot be replayed as a payment notice", () => {
    const link = new URL(epay.payUrl(account, { orderNo: "1", payType: "alipay", title: "积分充值", money: "10.00", notifyUrl: "https://a.test/n", returnUrl: "https://a.test/r" }));
    expect(md5Verify(link.searchParams, key)).toBe(true);
    expect(epay.readNotice(account, link.searchParams)?.tradeStatus).toBe("");
    link.searchParams.set("trade_status", "TRADE_SUCCESS");
    expect(epay.readNotice(account, link.searchParams)).toBeNull();
  });
});

test("the payment link carries exactly the documented parameters and never the key", () => {
  const url = epay.payUrl(account, { orderNo: "20261224010203123456789012345678", payType: "wxpay", title: "积分充值 1.00 元", money: "1.00", notifyUrl: "https://a.test/api/pay/notify", returnUrl: "https://a.test/api/pay/return" });
  const { origin, pathname, searchParams } = new URL(url);
  expect(origin + pathname).toBe("https://pay.example.com/submit.php");
  expect([...searchParams.keys()].sort()).toEqual(["money", "name", "notify_url", "out_trade_no", "pid", "return_url", "sign", "sign_type", "type"]);
  expect(searchParams.get("money")).toBe("1.00");
  expect(searchParams.get("sign")).toBe(makeSign(Object.fromEntries(searchParams), account.merchantKey));
  expect(url.includes(account.merchantKey)).toBe(false);
});

describe("money", () => {
  test("typed amounts allow at most two decimals", () => {
    expect(["1", "1.1", "1.10", "0.01", "2000", "100000"].map(parseYuan)).toEqual([100, 110, 110, 1, 200_000, 10_000_000]);
    for (const text of ["", " 1", "1 ", "-1", "+1", "1.", ".5", "01", "1.001", "1.100", "1e3", "0x10", "1,000", "１", "NaN", "Infinity", "100000.01", "9".repeat(400), "1.10\n"]) {
      expect(parseYuan(text)).toBeNull();
    }
  });

  test("gateway amounts are compared by value, not by spelling", () => {
    expect(["10", "10.0", "10.00", "10.000", "1.1", "1.10", "1.100"].map(parseGatewayAmount)).toEqual([1000, 1000, 1000, 1000, 110, 110, 110]);
    for (const text of ["", "1.101", "1.0999999999", "-10", "1.0E+3", "10.00 ", "10,00"]) {
      expect(parseGatewayAmount(text)).toBeNull();
    }
  });

  test("every amount survives formatting and parsing", () => {
    for (const fen of [1, 9, 10, 99, 100, 101, 110, 1005, 2_890, 113_999, 9_999_999, 10_000_000]) {
      expect(parseYuan(formatFen(fen))).toBe(fen);
      expect(parseGatewayAmount(String(Number(formatFen(fen))))).toBe(fen);
    }
    expect([1, 10, 100, 12345].map(formatFen)).toEqual(["0.01", "0.10", "1.00", "123.45"]);
  });

  test("credits use the same ratio as the rest of the site", () => {
    expect(creditsForFen(56, creditsPerYuan)).toBe(56);
    expect(formatYuan(creditsForFen(56, creditsPerYuan))).toBe("¥0.56");
    expect(creditsForFen(1_999, 10)).toBe(199);
  });
});

describe("addresses and titles", () => {
  test("gateway addresses are cleaned, and unsafe ones refused", () => {
    expect(normalizeGatewayUrl(" https://pay.example.com/ ")).toBe("https://pay.example.com");
    expect(normalizeGatewayUrl("https://pay.example.com/submit.php")).toBe("https://pay.example.com");
    expect(normalizeGatewayUrl("https://example.com/epay/")).toBe("https://example.com/epay");
    for (const bad of ["", "pay.example.com", "ftp://a.test", "file:///etc/passwd", "javascript:alert(1)", "https://u:p@a.test", "https://a.test/?a=1", "https://a.test/#x"]) {
      expect(normalizeGatewayUrl(bad)).toBeNull();
    }
  });

  test("callback addresses come from the configured site address and have no query", () => {
    expect(callbackUrls("https://img.example.com/")).toEqual({ notifyUrl: "https://img.example.com/api/pay/notify", returnUrl: "https://img.example.com/api/pay/return" });
    expect(callbackUrls("")).toBeNull();
    expect(callbackUrls("https://a.test/?x=1")).toBeNull();
  });

  test("the key is only sent over https or a private network", () => {
    for (const url of ["https://pay.example.com", "http://127.0.0.1:4020", "http://localhost:4020", "http://epay:4020", "http://10.0.0.2", "http://172.20.0.3", "http://[::1]:4020"]) {
      expect(canQueryGateway(url)).toBe(true);
    }
    for (const url of ["http://pay.example.com", "http://8.8.8.8", "http://172.32.0.1", "http://[2001:db8::1]", "http://127.0.0.1.evil.example", "http://10.evil.example"]) {
      expect(canQueryGateway(url)).toBe(false);
    }
  });

  test("titles fit what the platform stores: 64 characters, no emoji", () => {
    const values = { amount: "10.00", credits: "1000", unit: "积分", site: "A Rather Long English Site Title For Image Generation And Editing" };
    const long = renderOrderTitle("{site} - {credits} {unit} - {amount} CNY", values);
    expect(long.length).toBeLessThanOrEqual(64);
    expect(long.startsWith("A Rather Long")).toBe(true);
    expect(renderOrderTitle("🎨 {site} 充值", { ...values, site: "图🖼️室" })).toBe("图\ufe0f室 充值");
    expect(renderOrderTitle("🎨🎨", values)).toBe("积分充值");
  });

  test("titles drop characters that break signing and fit the length limit", () => {
    const values = { amount: "10.00", credits: "1000", unit: "积分", site: "A&B <店铺>" };
    expect(renderOrderTitle("积分充值 {amount} 元", values)).toBe("积分充值 10.00 元");
    expect(renderOrderTitle("{site} {credits}{unit}", values)).toBe("AB 店铺 1000积分");
    expect(renderOrderTitle("&=<>\"'%+#", values)).toBe("积分充值");
    const long = renderOrderTitle("充".repeat(60), values);
    expect(Buffer.byteLength(long)).toBe(120);
  });
});
