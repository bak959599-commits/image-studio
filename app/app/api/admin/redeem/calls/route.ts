import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { handleRouteError } from "@/lib/http";
import { listAdminCalls } from "@/lib/redeem-api";
import { listCallsSchema } from "@/lib/redeem-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 开放接口的调用记录，包括被拒绝的 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    requireAdmin(request);
    return NextResponse.json(listAdminCalls(listCallsSchema.parse(Object.fromEntries(request.nextUrl.searchParams))));
  } catch (error) {
    return handleRouteError(error);
  }
}
