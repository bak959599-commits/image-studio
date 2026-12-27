import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { handleRouteError, jsonError, readBodyWithLimit } from "@/lib/http";
import { resetSiteIcon, saveSiteIcon } from "@/lib/site-icon";
import { siteIconLimits } from "@/lib/site-icon-types";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// multipart 边界和字段头的余量
const multipartOverheadBytes = 64 * 1024;
const tooLarge = `图标文件过大，不能超过 ${siteIconLimits.sizeText}`;

export async function PUT(request: NextRequest): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    const body = await readBodyWithLimit(request, siteIconLimits.bytes + multipartOverheadBytes, tooLarge);
    const formData = await new Response(body, {
      headers: { "Content-Type": request.headers.get("content-type") ?? "" },
    })
      .formData()
      .catch(() => null);
    const files = formData?.getAll("icon") ?? [];
    const value = files[0];

    if (!(value instanceof File)) {
      return jsonError("请选择要上传的图标图片", 400);
    }
    if (files.length > 1) {
      return jsonError("每次只能上传一张图标", 400);
    }
    if (value.size > siteIconLimits.bytes) {
      return jsonError(tooLarge, 413);
    }
    return NextResponse.json({ icon: saveSiteIcon(admin.id, new Uint8Array(await value.arrayBuffer()), value.type) });
  } catch (error) {
    return handleRouteError(error);
  }
}

/** 恢复默认图标 */
export async function DELETE(request: NextRequest): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    return NextResponse.json({ icon: resetSiteIcon(admin.id) });
  } catch (error) {
    return handleRouteError(error);
  }
}
