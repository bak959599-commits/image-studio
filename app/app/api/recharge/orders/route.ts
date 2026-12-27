import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { createRechargeOrder, listOwnOrders } from "@/lib/recharge";
import { createRechargeOrderSchema, pageSchema } from "@/lib/recharge-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 自己的充值记录 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const user = requireUser(request);
    const { page, pageSize } = pageSchema.parse(Object.fromEntries(request.nextUrl.searchParams));
    return NextResponse.json(listOwnOrders(user.id, page, pageSize));
  } catch (error) {
    return handleRouteError(error);
  }
}

/** 下单，返回已签名的付款地址 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const user = requireUser(request);
    const input = createRechargeOrderSchema.parse(await readJson(request));
    return NextResponse.json({ order: createRechargeOrder(user.id, input) }, { status: 201 });
  } catch (error) {
    return handleRouteError(error);
  }
}
