import { NextRequest, NextResponse } from "next/server";
import { requireAdmin, sessionActor } from "@/lib/auth";
import { handleRouteError } from "@/lib/http";
import { checkOrderAsAdmin } from "@/lib/recharge-check";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 重新核对任意一笔订单 */
export async function POST(request: NextRequest, context: { params: Promise<{ orderNo: string }> }): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    const { orderNo } = await context.params;
    return NextResponse.json(await checkOrderAsAdmin(sessionActor(request, admin), orderNo));
  } catch (error) {
    return handleRouteError(error);
  }
}
