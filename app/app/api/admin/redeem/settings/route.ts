import { NextRequest, NextResponse } from "next/server";
import { requireAdmin, sessionActor } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { getAdminRedeemSettings, updateRedeemSettings } from "@/lib/redeem";
import { updateRedeemSettingsSchema } from "@/lib/redeem-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    requireAdmin(request);
    return NextResponse.json({ settings: getAdminRedeemSettings() });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function PUT(request: NextRequest): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    const input = updateRedeemSettingsSchema.parse(await readJson(request));
    return NextResponse.json({ settings: await updateRedeemSettings(sessionActor(request, admin), input) });
  } catch (error) {
    return handleRouteError(error);
  }
}
