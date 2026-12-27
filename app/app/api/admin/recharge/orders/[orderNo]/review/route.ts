import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { reviewOrder } from "@/lib/recharge-check";
import { reviewOrderSchema } from "@/lib/recharge-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 记下对一笔已到账订单的核实结论：钱确实收到了，或积分已经扣回。只作记录，不加减积分 */
export async function POST(request: NextRequest, context: { params: Promise<{ orderNo: string }> }): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    const { orderNo } = await context.params;
    const input = reviewOrderSchema.parse(await readJson(request));
    return NextResponse.json({ order: reviewOrder(admin.id, orderNo, input) });
  } catch (error) {
    return handleRouteError(error);
  }
}
