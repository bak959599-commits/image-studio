import { NextRequest, NextResponse } from "next/server";
import { openRoute, voidCode } from "@/lib/redeem-api";
import { voidCodeSchema } from "@/lib/redeem-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 开放接口：作废一张还没有兑换的卡密 */
export function POST(request: NextRequest): Promise<NextResponse> {
  return openRoute(request, "void", voidCodeSchema, (key, ip, input) => voidCode(key.id, ip, input));
}
