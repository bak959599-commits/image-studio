import { siteIconResponse } from "@/lib/site-icon";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 页面里已经写明了图标的地址；不看页面、直接请求这个地址的浏览器和爬虫也要能拿到。地址里没有版本号，只能短时间缓存 */
export function GET(): Response {
  return siteIconResponse(null);
}
