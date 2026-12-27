import type { NextRequest } from "next/server";
import { siteIconResponse } from "@/lib/site-icon";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 不用登录：登录页和浏览器标签页都要用 */
export function GET(request: NextRequest): Response {
  return siteIconResponse(request.nextUrl.searchParams.get("v"));
}
