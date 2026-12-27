import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { reorderImageModels } from "@/lib/image-models";
import { reorderImageModelsSchema } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function PUT(request: NextRequest): Promise<NextResponse> {
  try {
    requireAdmin(request);
    const { ids } = reorderImageModelsSchema.parse(await readJson(request));
    return NextResponse.json({ models: reorderImageModels(ids) });
  } catch (error) {
    return handleRouteError(error);
  }
}
