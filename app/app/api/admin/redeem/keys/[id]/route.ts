import { NextRequest, NextResponse } from "next/server";
import { requireAdmin, sessionActor } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { changeKey, removeKey } from "@/lib/redeem-api";
import { updateKeySchema } from "@/lib/redeem-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 改名、停用、收紧不需要密码；启用和放宽限制需要 */
export async function PATCH(request: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    const { id } = await context.params;
    const input = updateKeySchema.parse(await readJson(request));
    return NextResponse.json({ key: await changeKey(sessionActor(request, admin), id, input) });
  } catch (error) {
    return handleRouteError(error);
  }
}

/** 删除后立即失效，不能恢复 */
export async function DELETE(request: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    const { id } = await context.params;
    removeKey(admin.id, id);
    return NextResponse.json({ deleted: true });
  } catch (error) {
    return handleRouteError(error);
  }
}
