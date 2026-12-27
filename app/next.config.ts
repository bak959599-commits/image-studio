import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  outputFileTracingRoot: process.cwd(),
  serverExternalPackages: ["node:sqlite", "nodemailer"],
  // 本站不用 next/image。关掉之后 /_next/image 接口直接返回 404：这个接口不需要登录，历史上多次出过严重漏洞
  images: { unoptimized: true },
  poweredByHeader: false,
  // 对所有访客都把标题和分享卡片放在 <head> 里。默认只对几家搜索引擎这样做，其他的放在 <body> 末尾、由脚本挪过去，
  // 微信、QQ、Telegram 等抓取链接预览时不运行脚本，会读不到站点名称。本站的标题马上就有，不会因此变慢
  htmlLimitedBots: /.*/,
};

export default nextConfig;
