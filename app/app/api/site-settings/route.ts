import { NextRequest, NextResponse } from "next/server";
import { getRequestUser } from "@/lib/auth";
import { getPublicSiteSettings } from "@/lib/db";
import { handleRouteError } from "@/lib/http";
import { getVisibleNotice } from "@/lib/notice";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** notice 与有没有登录有关，因此不能让中间的缓存留下来给别人 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const notice = getVisibleNotice(() => getRequestUser(request) !== null);
    return NextResponse.json({ settings: getPublicSiteSettings(), notice }, { headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return handleRouteError(error);
  }
}
