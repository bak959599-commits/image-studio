import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { getCreditSettings, getUserFunds, listCreditEntries } from "@/lib/db";
import { handleRouteError } from "@/lib/http";
import { listCreditEntriesSchema } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    requireAdmin(request);
    const { page, pageSize, q, type, userId } = listCreditEntriesSchema.parse(Object.fromEntries(request.nextUrl.searchParams));
    const { entries, total } = listCreditEntries({ userId, query: q, type, page, pageSize });
    const { usdCnyRate } = getCreditSettings();
    return NextResponse.json({ entries, total, page, pageSize, usdCnyRate, funds: userId ? getUserFunds(userId) : null });
  } catch (error) {
    return handleRouteError(error);
  }
}
