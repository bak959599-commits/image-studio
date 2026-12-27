import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { getPromptOptimizerSettings } from "@/lib/db";
import { handleRouteError, jsonError, readJson } from "@/lib/http";
import { optimizePromptWithModel } from "@/lib/prompt-optimizer";
import { assertPromptOptimizerRate } from "@/lib/rate-limit";
import { optimizePromptSchema } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const user = requireUser(request);
    if (!getPromptOptimizerSettings().enabled) {
      return jsonError("管理员已关闭提示词优化", 403);
    }
    const input = optimizePromptSchema.parse(await readJson(request));
    assertPromptOptimizerRate(user.id);
    const prompt = await optimizePromptWithModel(input);
    return NextResponse.json({ prompt });
  } catch (error) {
    return handleRouteError(error);
  }
}
