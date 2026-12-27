// 登录之后回到原来的页面。next 写在地址里，任何人都能构造，只能跳到本站。
// 在浏览器里运行，不用 URL.canParse：一些手机应用内置的浏览器还没有它。

/**
 * 解析登录页地址里的 next，返回可以直接跳转的完整地址；不能用时返回首页。origin 传 location.origin。
 * 必须原样使用返回值：同源地址的路径可以是 //evil.com（例如 /.//evil.com），只取其中的路径再跳转就到了站外。
 */
export function safeNextUrl(next: string | null | undefined, origin: string): string {
  const home = new URL("/", origin).href;
  try {
    const { href } = new URL(next || "/", origin);
    // 不能只比较 origin：blob: 地址的 origin 也是本站
    return href.startsWith(home) ? href : home;
  } catch {
    return home; // 不是地址
  }
}
