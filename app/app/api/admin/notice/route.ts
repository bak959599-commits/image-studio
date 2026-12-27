import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { getAdminNotice, updateNotice, updateNoticeSchema } from "@/lib/notice";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    requireAdmin(request);
    return NextResponse.json({ notice: getAdminNotice() });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function PUT(request: NextRequest): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    const input = updateNoticeSchema.parse(await readJson(request));
    return NextResponse.json({ notice: updateNotice(admin.id, input) });
  } catch (error) {
    return handleRouteError(error);
  }
}
