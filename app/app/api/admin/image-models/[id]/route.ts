import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { deleteImageModel, updateImageModel } from "@/lib/image-models";
import { createImageModelSchema, toggleImageModelSchema } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

interface RouteContext {
  params: Promise<{ id: string }>;
}

export async function PATCH(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  try {
    requireAdmin(request);
    const { id } = await context.params;
    const body = (await readJson(request)) as Record<string, unknown>;
    const input = "apiModel" in body ? createImageModelSchema.parse(body) : toggleImageModelSchema.parse(body);
    return NextResponse.json({ model: updateImageModel(id, input) });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function DELETE(request: NextRequest, context: RouteContext): Promise<NextResponse> {
  try {
    requireAdmin(request);
    const { id } = await context.params;
    deleteImageModel(id);
    return NextResponse.json({ ok: true });
  } catch (error) {
    return handleRouteError(error);
  }
}
