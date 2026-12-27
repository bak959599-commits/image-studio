import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { getUserFunds, listCreditEntries } from "@/lib/db";
import { handleRouteError } from "@/lib/http";
import { listCreditEntriesSchema } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 当前用户自己的消费记录 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const user = requireUser(request);
    const { page, pageSize, type } = listCreditEntriesSchema.parse(Object.fromEntries(request.nextUrl.searchParams));
    const { entries, total } = listCreditEntries({ userId: user.id, type, page, pageSize });
    return NextResponse.json({
      // 不向普通用户暴露操作的管理员和上游成本
      entries: entries.map((entry) => ({ ...entry, actorName: null, upstreamCostUsd: null })),
      total,
      page,
      pageSize,
      funds: getUserFunds(user.id),
    });
  } catch (error) {
    return handleRouteError(error);
  }
}
