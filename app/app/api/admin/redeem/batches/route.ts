import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { handleRouteError } from "@/lib/http";
import { listAdminBatches } from "@/lib/redeem";
import { listBatchesSchema } from "@/lib/redeem-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 批次，新的在前 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    requireAdmin(request);
    return NextResponse.json(listAdminBatches(listBatchesSchema.parse(Object.fromEntries(request.nextUrl.searchParams))));
  } catch (error) {
    return handleRouteError(error);
  }
}
