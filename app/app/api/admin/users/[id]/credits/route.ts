import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { adjustUserBalance, getUserById } from "@/lib/db";
import { handleRouteError, jsonError, readJson } from "@/lib/http";
import { adjustCreditsSchema } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 充值（正数）或扣减（负数）用户余额 */
export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    const { id } = await context.params;
    const { amount, note } = adjustCreditsSchema.parse(await readJson(request));
    if (!getUserById(id)) {
      return jsonError("用户不存在", 404);
    }
    return NextResponse.json({ funds: adjustUserBalance({ userId: id, amount, note, actorId: admin.id }) });
  } catch (error) {
    return handleRouteError(error);
  }
}
