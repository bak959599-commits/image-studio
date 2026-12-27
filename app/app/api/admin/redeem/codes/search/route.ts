import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { listAdminCodes } from "@/lib/redeem";
import { listCodesSchema } from "@/lib/redeem-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 与列表相同，另外可以用 q 搜索卡密。卡密放在请求体里，不放在地址里，免得留在各处的访问日志中 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    requireAdmin(request);
    return NextResponse.json(listAdminCodes(listCodesSchema.parse(await readJson(request))));
  } catch (error) {
    return handleRouteError(error);
  }
}
