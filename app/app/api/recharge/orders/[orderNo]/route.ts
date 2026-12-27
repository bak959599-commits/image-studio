import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { handleRouteError } from "@/lib/http";
import { getOwnOrder } from "@/lib/recharge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest, context: { params: Promise<{ orderNo: string }> }): Promise<NextResponse> {
  try {
    const user = requireUser(request);
    const { orderNo } = await context.params;
    return NextResponse.json({ order: getOwnOrder(user.id, orderNo) });
  } catch (error) {
    return handleRouteError(error);
  }
}
