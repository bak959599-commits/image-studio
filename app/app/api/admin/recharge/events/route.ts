import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { handleRouteError } from "@/lib/http";
import { listAdminEvents } from "@/lib/recharge";
import { listEventsSchema } from "@/lib/recharge-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 异常通知：需要处理的（action）和仅供参考的（info） */
export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    requireAdmin(request);
    return NextResponse.json(listAdminEvents(listEventsSchema.parse(Object.fromEntries(request.nextUrl.searchParams))));
  } catch (error) {
    return handleRouteError(error);
  }
}
