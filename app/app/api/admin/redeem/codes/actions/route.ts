import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { changeAdminCodes } from "@/lib/redeem";
import { changeCodesSchema } from "@/lib/redeem-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 停用、启用、作废、删除：若干张、整个批次，或某个接口密钥生成的全部 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    const input = changeCodesSchema.parse(await readJson(request));
    return NextResponse.json(await changeAdminCodes(admin.id, input));
  } catch (error) {
    return handleRouteError(error);
  }
}
