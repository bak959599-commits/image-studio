import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { appConfig } from "@/lib/config";
import { getCreditSettings } from "@/lib/db";
import { handleRouteError, readJson } from "@/lib/http";
import { createImageModels, listImageModels } from "@/lib/image-models";
import { createImageModelSchema } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    requireAdmin(request);
    return NextResponse.json({ models: listImageModels(), defaultCostPerImage: appConfig.costPerImage, priceSettings: getCreditSettings() });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    requireAdmin(request);
    const input = createImageModelSchema.parse(await readJson(request));
    const [model] = createImageModels([input]);
    return NextResponse.json({ model }, { status: 201 });
  } catch (error) {
    return handleRouteError(error);
  }
}
