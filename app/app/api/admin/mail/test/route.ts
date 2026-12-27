import { NextRequest, NextResponse } from "next/server";
import { requireAdmin, sessionActor } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { sendTestMail } from "@/lib/mail";
import { sendTestMailSchema } from "@/lib/mail-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 用现在保存的设置发一封测试邮件。没有发出去也返回 200，原因在 result.reason 里 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    const { to } = sendTestMailSchema.parse(await readJson(request));
    return NextResponse.json(await sendTestMail(sessionActor(request, admin), to));
  } catch (error) {
    return handleRouteError(error);
  }
}
