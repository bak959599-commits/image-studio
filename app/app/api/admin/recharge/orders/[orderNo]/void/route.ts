import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { voidOrder } from "@/lib/recharge-check";
import { voidOrderSchema } from "@/lib/recharge-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 作废一笔还没有到账的订单，之后付款也不会到账。在支付平台退款之前先做这一步 */
export async function POST(request: NextRequest, context: { params: Promise<{ orderNo: string }> }): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    const { orderNo } = await context.params;
    const { reason } = voidOrderSchema.parse(await readJson(request));
    return NextResponse.json({ order: voidOrder(admin.id, orderNo, reason) });
  } catch (error) {
    return handleRouteError(error);
  }
}
