import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { updateImageModels } from "@/lib/image-models";
import { bulkUpdateImageModelsSchema } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function PATCH(request: NextRequest): Promise<NextResponse> {
  try {
    requireAdmin(request);
    const { autoPrice, changes, ids, usagePricing } = bulkUpdateImageModelsSchema.parse(await readJson(request));
    return NextResponse.json({ updated: updateImageModels(ids, changes, { autoPrice, usagePricing }).length });
  } catch (error) {
    return handleRouteError(error);
  }
}
