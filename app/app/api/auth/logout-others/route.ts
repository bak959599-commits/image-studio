import { NextRequest, NextResponse } from "next/server";
import { endOtherSessions } from "@/lib/admin-security";
import { requireUser, sessionActor, setSessionCookie } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { assertPasswordCheckRate } from "@/lib/rate-limit";
import { confirmPasswordSchema } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 退出当前账号的其他登录，当前浏览器换成新的登录，原来的 Cookie 立即失效。怀疑登录被盗用时使用，因此需要密码 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const user = requireUser(request);
    assertPasswordCheckRate(request);
    const { currentPassword } = confirmPasswordSchema.parse(await readJson(request, { emptyValue: {} }));
    const { ended, token } = await endOtherSessions(sessionActor(request, user), currentPassword);
    const response = NextResponse.json({ ended });
    setSessionCookie(response, token);
    return response;
  } catch (error) {
    return handleRouteError(error);
  }
}
