import { NextRequest, NextResponse } from "next/server";
import { createAccount } from "@/lib/admin-security";
import { requireAdmin, sessionActor } from "@/lib/auth";
import { getUserByEmail, getUserGroup, listUsersPage, toPublicUser } from "@/lib/db";
import { handleRouteError, jsonError, readJson } from "@/lib/http";
import { createAdminUserSchema, listAdminUsersQuerySchema } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    requireAdmin(request);
    const input = listAdminUsersQuerySchema.parse(Object.fromEntries(request.nextUrl.searchParams));
    const result = listUsersPage(input);
    return NextResponse.json({
      users: result.users.map(toPublicUser),
      pagination: result.pagination,
      summary: result.summary,
    });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    const input = createAdminUserSchema.parse(await readJson(request));

    if (getUserByEmail(input.email)) {
      return jsonError("该邮箱已注册", 409, "email_taken");
    }

    if (input.groupId && !getUserGroup(input.groupId)) {
      return jsonError("分组不存在", 400);
    }

    const user = await createAccount(sessionActor(request, admin), input);

    return NextResponse.json({ user: toPublicUser(user) }, { status: 201 });
  } catch (error) {
    return handleRouteError(error);
  }
}
