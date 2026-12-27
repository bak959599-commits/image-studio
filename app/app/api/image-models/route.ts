import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { appConfig } from "@/lib/config";
import { getPromptOptimizerSettings } from "@/lib/db";
import { handleRouteError } from "@/lib/http";
import { getAvailableImageModels, toPublicImageModel } from "@/lib/image-models";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    requireUser(request);
    const { status, models } = getAvailableImageModels();
    return NextResponse.json({
      status,
      models: models.map((model) => toPublicImageModel(model)),
      promptOptimizerEnabled: getPromptOptimizerSettings().enabled,
      maxUploadMb: appConfig.maxUploadMb,
    });
  } catch (error) {
    return handleRouteError(error);
  }
}
