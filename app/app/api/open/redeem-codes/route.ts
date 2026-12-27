import { NextRequest, NextResponse } from "next/server";
import { issueCodes, openRoute } from "@/lib/redeem-api";
import { issueCodesSchema } from "@/lib/redeem-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 开放接口：生成卡密。用接口密钥认证，不认 Cookie */
export function POST(request: NextRequest): Promise<NextResponse> {
  return openRoute(request, "issue", issueCodesSchema, (key, ip, input) => issueCodes(key.id, ip, input));
}
