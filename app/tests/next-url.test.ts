import { describe, expect, test } from "bun:test";
import { safeNextUrl } from "../lib/next-url";

const origin = "https://img.example.test";
const home = `${origin}/`;

describe("where to go after logging in", () => {
  test("a page of this site is kept with its parameters", () => {
    expect(safeNextUrl("/recharge?order=1&x=%2F#a", origin)).toBe(`${origin}/recharge?order=1&x=%2F#a`);
    expect(safeNextUrl(`${origin}/history`, origin)).toBe(`${origin}/history`);
    expect(safeNextUrl("/recharge?returned=1", "http://localhost:3000")).toBe("http://localhost:3000/recharge?returned=1");
  });

  test("nothing, or something that is not an address of this site, means the home page", () => {
    for (const next of [null, undefined, "", "//evil.com", "/\\evil.com", "\\\\evil.com", "https://evil.com/x", "http://img.example.test/", "https://img.example.test@evil.com/", "https://evil.com@img.example.test/", "https://img.example.test:8443/", "javascript:alert(1)", "data:text/html,x", "blob:https://img.example.test/x", "https://", "http:\\\\evil.com", "\t//evil.com"]) {
      expect(safeNextUrl(next, origin)).toBe(home);
    }
  });

  test("whatever is given, following the result never leaves the site", () => {
    const tricky = [
      "/.//evil.com", "/.//evil.com/login?a=1", "/a/..//evil.com", "/a/../\\evil.com", "https:/.//evil.com", "/%2e//evil.com/x", ".//evil.com/x",
      `${origin}//evil.com`, `${origin}//evil.com/x`, `${origin}/\\evil.com`, "https:evil.com", "/%2e%2e//evil.com", "/\t/evil.com", "/\n//evil.com", "?//evil.com", "#//evil.com", "///evil.com", "/ //evil.com",
    ];
    for (const next of tricky) {
      const result = safeNextUrl(next, origin);
      // 浏览器会把跳转目标再解析一次，以当前页面的地址为基准
      expect(new URL(result, origin).origin).toBe(origin);
      expect(new URL(result, `${origin}/login?next=x`).origin).toBe(origin);
      expect(result.startsWith(home)).toBe(true);
    }
  });
});
