import { NextRequest, NextResponse } from "next/server";
import { requireAdmin, sessionActor } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { getAdminMailSettings, updateMailSettings } from "@/lib/mail";
import { updateMailSettingsSchema } from "@/lib/mail-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    requireAdmin(request);
    return NextResponse.json({ settings: getAdminMailSettings() });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function PUT(request: NextRequest): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    const input = updateMailSettingsSchema.parse(await readJson(request));
    return NextResponse.json({ settings: await updateMailSettings(sessionActor(request, admin), input) });
  } catch (error) {
    return handleRouteError(error);
  }
}
