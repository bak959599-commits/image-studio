import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { handleRouteError } from "@/lib/http";
import { checkOwnOrder } from "@/lib/recharge-check";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 向支付平台核对自己的订单，确认付款后立即到账 */
export async function POST(request: NextRequest, context: { params: Promise<{ orderNo: string }> }): Promise<NextResponse> {
  try {
    const user = requireUser(request);
    const { orderNo } = await context.params;
    return NextResponse.json(await checkOwnOrder(user.id, orderNo));
  } catch (error) {
    return handleRouteError(error);
  }
}
