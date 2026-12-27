import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { handleRouteError, jsonError, readJson } from "@/lib/http";
import { generateCodes, listAdminCodes } from "@/lib/redeem";
import { generateCodesSchema, listCodesSchema } from "@/lib/redeem-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    requireAdmin(request);
    if (request.nextUrl.searchParams.has("q")) {
      return jsonError("搜索卡密请用 POST /api/admin/redeem/codes/search，不要放在地址里", 400, "use_search");
    }
    return NextResponse.json(listAdminCodes(listCodesSchema.parse(Object.fromEntries(request.nextUrl.searchParams))));
  } catch (error) {
    return handleRouteError(error);
  }
}

/** 批量生成。不返回卡密本身，要用导出接口取 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    const input = generateCodesSchema.parse(await readJson(request));
    return NextResponse.json({ batch: generateCodes(admin.id, input) }, { status: 201 });
  } catch (error) {
    return handleRouteError(error);
  }
}
