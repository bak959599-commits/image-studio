import { NextRequest, NextResponse } from "next/server";
import {
  assertSameOrigin,
  createUserSession,
  defaultGroupIdForRegistration,
  hashPasswordAsync,
  isBootstrapTokenAccepted,
  isRegistrationOpen,
  nextUserRoleForRegistration,
  setSessionCookie,
} from "@/lib/auth";
import { atomic, createUser, getUserByEmail, isEmailCodeRequired, toPublicUser } from "@/lib/db";
import { assertEmailAllowed, assertEmailCode, spendEmailCode } from "@/lib/email-code";
import { handleRouteError, jsonError, readJson } from "@/lib/http";
import { assertRegistrationRate } from "@/lib/rate-limit";
import { registerSchema } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const maxBodyBytes = 16 * 1024;

function refusal(input: { email: string; bootstrapToken: string | null }): NextResponse | null {
  if (!isRegistrationOpen()) {
    return jsonError("当前站点暂未开放注册，请联系管理员创建账号", 403);
  }

  if (!isBootstrapTokenAccepted(input.bootstrapToken)) {
    return jsonError("初始化口令不正确，请填写部署时设置的口令以创建首个管理员", 403);
  }

  return getUserByEmail(input.email) ? jsonError("该邮箱已注册", 409) : null;
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    assertSameOrigin(request);
    const refund = assertRegistrationRate(request);
    const input = registerSchema.parse(await readJson(request, { maxBytes: maxBodyBytes }));
    const refused = refusal(input);
    if (refused) {
      return refused;
    }
    assertEmailAllowed(input.email);
    if (isEmailCodeRequired()) {
      assertEmailCode(input.email, input.emailCode);
    }

    const passwordHash = await hashPasswordAsync(input.password).catch((error: unknown) => {
      refund(); // 排队已满，没有注册成
      throw error;
    });
    return atomic((database) => {
      // 等待期间可能有别人注册成了首个管理员、用了同一个邮箱，或注册被关闭
      const refusedNow = refusal(input);
      if (refusedNow) {
        return refusedNow;
      }
      if (isEmailCodeRequired()) {
        spendEmailCode(database, input.email, input.emailCode);
      }
      const user = createUser({
        email: input.email,
        name: input.name,
        passwordHash,
        role: nextUserRoleForRegistration(),
        groupId: defaultGroupIdForRegistration(),
        monthlyQuota: null,
      });
      const { token } = createUserSession(user.id);
      const response = NextResponse.json({ user: toPublicUser(user) }, { status: 201 });
      setSessionCookie(response, token);
      return response;
    });
  } catch (error) {
    return handleRouteError(error);
  }
}
