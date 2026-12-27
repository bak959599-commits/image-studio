import { NextRequest, NextResponse } from "next/server";
import { verifyLogin } from "@/lib/admin-security";
import { assertSameOrigin, createUserSession, setSessionCookie } from "@/lib/auth";
import { toPublicUser } from "@/lib/db";
import { handleRouteError, jsonError, readJson } from "@/lib/http";
import { assertPasswordCheckRate, reserveLogin } from "@/lib/rate-limit";
import { loginSchema } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const maxBodyBytes = 16 * 1024;

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    assertSameOrigin(request);
    assertPasswordCheckRate(request);
    const input = loginSchema.parse(await readJson(request, { maxBytes: maxBodyBytes }));
    const attempt = reserveLogin(request, input.email);
    if (!attempt) {
      return jsonError("登录失败次数过多，请稍后再试", 429);
    }

    const user = await verifyLogin(input.email, input.password).catch((error: unknown) => {
      attempt.refund();
      throw error;
    });
    if (!user) {
      return jsonError("邮箱或密码不正确", 401);
    }
    if (user.status === "disabled") {
      return jsonError("账号已被禁用，请联系管理员", 403);
    }
    attempt.clear();

    const { token } = createUserSession(user.id);
    const response = NextResponse.json({ user: toPublicUser(user) });
    setSessionCookie(response, token);
    return response;
  } catch (error) {
    return handleRouteError(error);
  }
}
