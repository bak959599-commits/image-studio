import { NextRequest, NextResponse } from "next/server";
import { requireAdmin, sessionActor } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { createKey, listAdminKeys } from "@/lib/redeem-api";
import { createKeySchema } from "@/lib/redeem-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    requireAdmin(request);
    return NextResponse.json(listAdminKeys());
  } catch (error) {
    return handleRouteError(error);
  }
}

/** 创建接口密钥，需要登录密码。密钥只在这次响应里出现 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    const input = createKeySchema.parse(await readJson(request));
    return NextResponse.json(await createKey(sessionActor(request, admin), input), { status: 201, headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return handleRouteError(error);
  }
}
