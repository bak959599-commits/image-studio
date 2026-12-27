import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { handleRouteError } from "@/lib/http";
import { getAdminCode } from "@/lib/redeem";
import { pageSchema } from "@/lib/redeem-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 一张卡密和它的兑换记录 */
export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  try {
    requireAdmin(request);
    const { id } = await context.params;
    return NextResponse.json(getAdminCode(id, pageSchema.parse(Object.fromEntries(request.nextUrl.searchParams))));
  } catch (error) {
    return handleRouteError(error);
  }
}
