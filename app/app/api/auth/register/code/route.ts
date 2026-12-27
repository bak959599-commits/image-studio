import { NextRequest, NextResponse } from "next/server";
import { assertSameOrigin } from "@/lib/auth";
import { assertCodeAvailable, ResendTooSoonError, sendRegistrationCode } from "@/lib/email-code";
import { handleRouteError, readJson } from "@/lib/http";
import { requestEmailCodeSchema } from "@/lib/mail-schemas";
import { emailCodeRules } from "@/lib/mail-types";
import { assertEmailCodeRate } from "@/lib/rate-limit";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const maxBodyBytes = 4 * 1024;

/** 给要注册的邮箱发一个验证码 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    assertSameOrigin(request);
    const { email } = requestEmailCodeSchema.parse(await readJson(request, { maxBytes: maxBodyBytes }));
    assertCodeAvailable(email);
    assertEmailCodeRate(request);
    await sendRegistrationCode(email);
    return NextResponse.json({ resendAfterSeconds: emailCodeRules.resendSeconds, expiresInMinutes: emailCodeRules.minutes });
  } catch (error) {
    if (error instanceof ResendTooSoonError) {
      return NextResponse.json({ error: error.message, code: error.publicCode, resendAfterSeconds: error.waitSeconds }, { status: error.status });
    }
    return handleRouteError(error);
  }
}
