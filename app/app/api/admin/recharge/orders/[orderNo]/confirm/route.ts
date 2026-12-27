import { NextRequest, NextResponse } from "next/server";
import { requireAdmin, sessionActor } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { confirmOrder } from "@/lib/recharge-check";
import { confirmOrderSchema } from "@/lib/recharge-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 线下核实入账：先由支付平台确认；平台无法确认时，管理员要声明已核实并输入登录密码 */
export async function POST(request: NextRequest, context: { params: Promise<{ orderNo: string }> }): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    const { orderNo } = await context.params;
    const input = confirmOrderSchema.parse(await readJson(request));
    return NextResponse.json({ order: await confirmOrder(sessionActor(request, admin), orderNo, input) });
  } catch (error) {
    return handleRouteError(error);
  }
}
