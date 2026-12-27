import { NextRequest, NextResponse } from "next/server";
import { appConfig } from "@/lib/config";
import { createId, createSourceImage, imagePublicUrl } from "@/lib/db";
import { requireUser } from "@/lib/auth";
import { handleRouteError, jsonError, readBodyWithLimit } from "@/lib/http";
import { assertSupportedImageBytes, saveSourceImageFile } from "@/lib/storage";
import { pageOwnerSchema } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

// multipart 边界和字段头的余量
const multipartOverheadBytes = 64 * 1024;

export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const user = requireUser(request);
    const maxBytes = appConfig.maxUploadMb * 1024 * 1024;
    const tooLarge = `参考图过大，单张不能超过 ${appConfig.maxUploadMb} MB`;
    const body = await readBodyWithLimit(request, maxBytes + multipartOverheadBytes, tooLarge);
    const formData = await new Response(body, {
      headers: { "Content-Type": request.headers.get("content-type") ?? "" },
    })
      .formData()
      .catch(() => null);
    const { ownerId } = pageOwnerSchema.parse({ ownerId: formData?.get("ownerId") ?? undefined });
    if (ownerId !== undefined && ownerId !== user.id) {
      // 同一个浏览器在别的标签页换了账号，这个页面还不知道。放过去图片就会存到新账号名下
      return jsonError("当前登录的账号已经换了，这次没有上传", 412, "owner_changed");
    }
    const files = formData?.getAll("image") ?? [];
    const value = files[0];

    if (!(value instanceof File)) {
      return jsonError("请上传参考图", 400);
    }
    if (files.length > 1) {
      return jsonError("每次只能上传一张参考图", 400);
    }
    if (value.size > maxBytes) {
      return jsonError(tooLarge, 413);
    }

    const bytes = new Uint8Array(await value.arrayBuffer());
    assertSupportedImageBytes(bytes, value.type);
    const sourceId = createId("src");
    const filePath = await saveSourceImageFile({
      sourceId,
      fileName: value.name,
      bytes,
      mimeType: value.type,
    });

    const source = createSourceImage({
      userId: user.id,
      filePath,
      width: 0,
      height: 0,
      originalName: value.name,
      mimeType: value.type,
    });

    return NextResponse.json(
      {
        imageId: source.id,
        url: imagePublicUrl(source.file_path),
      },
      { status: 201 },
    );
  } catch (error) {
    return handleRouteError(error);
  }
}
