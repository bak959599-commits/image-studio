import { describe, expect, test } from "bun:test";
import { codeAlphabet, describeWeakness, displayOf, generateCode, maskCode, normalizeCode, normalizeSearch } from "../lib/redeem-code";
import { normalizePurchaseUrl, parseRedeemSettings } from "../lib/redeem-settings";

describe("generated codes", () => {
  test("are 25 random characters in groups, without look-alikes, and never repeat", () => {
    const codes = Array.from({ length: 5_000 }, () => generateCode());
    expect(codes.every((code) => /^([2-9A-HJKMNP-Z]{5}-){4}[2-9A-HJKMNP-Z]{5}$/.test(code))).toBe(true);
    expect(new Set(codes).size).toBe(codes.length);
    expect([..."01ILO"].some((character) => codeAlphabet.includes(character))).toBe(false);
    expect(new Set(codeAlphabet).size).toBe(31);
    // 熵不少于 100 位；每个字符出现的次数大致相同，说明没有偏向
    expect(25 * Math.log2(codeAlphabet.length)).toBeGreaterThan(100);
    const counts = new Map<string, number>();
    for (const character of codes.join("").replaceAll("-", "")) counts.set(character, (counts.get(character) ?? 0) + 1);
    const expected = (5_000 * 25) / 31;
    expect(counts.size).toBe(31);
    expect([...counts.values()].every((count) => Math.abs(count - expected) < expected * 0.12)).toBe(true);
  });

  test("the prefix is part of the code and does not replace any random character", () => {
    const code = generateCode("VIP2027");
    expect(/^VIP2027-([0-9A-Z]{5}-){4}[0-9A-Z]{5}$/.test(code)).toBe(true);
    expect(normalizeCode(code)).toBe(code.replaceAll("-", ""));
  });

  test("are never called weak", () => {
    for (let index = 0; index < 2_000; index += 1) expect(describeWeakness(normalizeCode(generateCode()) as string)).toBeNull();
  });
});

describe("comparing codes", () => {
  test("ignores case, spaces, dashes of any kind, full-width letters and invisible characters", () => {
    const written = ["ABCDE-23456-FGHJK", "abcde-23456-fghjk", "ABCDE 23456 FGHJK", " \tabcde23456fghjk\r\n", "ＡＢＣＤＥ－２３４５６－ＦＧＨＪＫ", "ABCDE–23456—FGHJK", "ABCDE−23456‐FGHJK", "\u200BABCDE\u00AD23456\uFEFFFGHJK", "ABCDE\u00A023456\u3000FGHJK"];
    expect(new Set(written.map(normalizeCode))).toEqual(new Set(["ABCDE23456FGHJK"]));
  });

  test("refuses anything that is not a code", () => {
    for (const text of ["", "ABC", "1234567", "卡密：ABCDE23456FGHJK", "ABCDE23456,1000", "ABCDE_23456", "ABCDE23456'--", "ßßßßßßßßßß", "ABCDEFGH\u0130J", "A".repeat(65)]) {
      expect([text, normalizeCode(text)]).toEqual([text, null]);
    }
    expect([normalizeCode("12345678")?.length, normalizeCode("A".repeat(64))?.length]).toEqual([8, 64]);
  });

  test("searching accepts the first few characters", () => {
    expect([normalizeSearch("abcd-2"), normalizeSearch(" v "), normalizeSearch("中文"), normalizeSearch("%_"), normalizeSearch("---")]).toEqual(["ABCD2", "V", null, null, null]);
  });
});

describe("showing codes", () => {
  test("the masked form never shows more than half, however short the code is", () => {
    expect(maskCode("ABCDE23456FGHJKMNPQRSTUVW")).toBe("ABCD****TUVW");
    expect([maskCode("ABCDEFGH"), maskCode("ABCDEFGHJKMN")]).toEqual(["AB****GH", "ABC****KMN"]);
    for (let length = 8; length <= 64; length += 1) expect(maskCode("A".repeat(length)).replaceAll("*", "").length).toBeLessThanOrEqual(length / 2);
  });

  test("a code typed by an admin keeps its look, minus what would break a file", () => {
    expect(displayOf("  -vip–2027   abcd-\u200B ")).toBe("vip-2027 abcd");
    expect(displayOf("=ABC")).toBe("=ABC"); // 不会保存：等号不是卡密的字符
    expect(normalizeCode("=ABCDEFGH")).toBeNull();
  });
});

test("codes that are easy to guess are named with a reason", () => {
  const weak: Array<[string, RegExp]> = [["88888888", /重复/], ["ABABABABABABABAB", /重复/], ["1234567890123456", /连续/], ["ABCDEFGHIJKLMNOP", /连续/], ["87654321", /连续/], ["A1B2C3D4", /太短/], ["K7Q2M9XR", /太短/], ["271828182845", /太短/]];
  for (const [code, reason] of weak) expect([code, reason.test(describeWeakness(code) ?? "")]).toEqual([code, true]);
  for (const code of ["7391846205738164", "K7Q2M9XRTW", "QZPLMWXNVTRB", "9F3K-27QX-8MPL".replaceAll("-", "")]) expect([code, describeWeakness(code)]).toEqual([code, null]);
});

test("the purchase link must be a plain web address", () => {
  expect(normalizePurchaseUrl("https://pay.ldxp.cn/shop/abc?from=1#x")).toBe("https://pay.ldxp.cn/shop/abc?from=1#x");
  for (const url of ["javascript:alert(1)", "data:text/html,x", "ftp://a.example/x", "//shop.example.com", "shop.example.com", "https://user:pw@shop.example.com/", "https://", " "]) expect(normalizePurchaseUrl(url)).toBeNull();
});

test("damaged settings mean switched off, missing ones get their defaults", () => {
  expect([parseRedeemSettings(null).enabled, parseRedeemSettings("{oops").enabled]).toEqual([false, false]);
  expect(parseRedeemSettings('{"enabled":true}')).toEqual({ enabled: true, purchaseUrl: "", description: "", maxQuantity: 500, maxCreditsPerCode: 100_000 });
});
