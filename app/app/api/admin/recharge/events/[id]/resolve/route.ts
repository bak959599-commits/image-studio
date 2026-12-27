import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { resolveRechargeEvent } from "@/lib/recharge";
import { resolveEventSchema } from "@/lib/recharge-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 把异常通知标记为已处理，记录处理人和备注 */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    const { id } = await context.params;
    const { note } = resolveEventSchema.parse(await readJson(request, { emptyValue: {} }));
    return NextResponse.json({ event: resolveRechargeEvent(admin.id, id, note) });
  } catch (error) {
    return handleRouteError(error);
  }
}
