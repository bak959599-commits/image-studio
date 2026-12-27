import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { handleRouteError } from "@/lib/http";
import { getRechargeOptions } from "@/lib/recharge";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 可选的支付方式和金额；未开启时只返回 enabled: false */
export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    requireUser(request);
    return NextResponse.json(getRechargeOptions());
  } catch (error) {
    return handleRouteError(error);
  }
}
