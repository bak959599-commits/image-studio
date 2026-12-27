import { NextRequest, NextResponse } from "next/server";
import { openRoute, queryCode } from "@/lib/redeem-api";
import { lookupCodeSchema } from "@/lib/redeem-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 开放接口：查询一张卡密的状态。卡密放在请求体里，不放在地址里，免得留在各处的访问日志中 */
export function POST(request: NextRequest): Promise<NextResponse> {
  return openRoute(request, "query", lookupCodeSchema, (_key, _ip, { code }) => queryCode(code));
}
