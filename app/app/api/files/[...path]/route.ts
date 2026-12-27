import { NextRequest } from "next/server";
import { requireUser } from "@/lib/auth";
import { getGeneratedImageByFilePath, getSourceImageByFilePath } from "@/lib/db";
import { handleRouteError, jsonError } from "@/lib/http";
import { assertGeneratedImageAccess, assertSourceImageAccess } from "@/lib/permissions";
import { readStorageFile } from "@/lib/storage";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  const response = await serveFile(request, context);
  if (!response.ok) {
    // 路径以图片后缀结尾，CDN 默认会短暂缓存 401 / 404，必须显式禁止。
    response.headers.set("Cache-Control", "private, no-store");
  }
  return response;
}

async function serveFile(
  request: NextRequest,
  context: { params: Promise<{ path: string[] }> },
): Promise<Response> {
  try {
    const user = requireUser(request);
    const { path } = await context.params;
    const relativePath = path.map(decodeURIComponent).join("/");
    const generated = getGeneratedImageByFilePath(relativePath);
    const source = generated ? null : getSourceImageByFilePath(relativePath);
    if (generated) {
      assertGeneratedImageAccess(user, generated);
    } else if (source) {
      assertSourceImageAccess(user, source);
    } else {
      return jsonError("图片不存在", 404);
    }

    const file = await readStorageFile(relativePath);
    const body = file.bytes.buffer.slice(
      file.bytes.byteOffset,
      file.bytes.byteOffset + file.bytes.byteLength,
    ) as ArrayBuffer;

    return new Response(body, {
      headers: {
        "Content-Type": file.mimeType,
        // 图片按用户鉴权：只允许浏览器缓存，CDN 等共享缓存不得保存。
        "Cache-Control": "private, max-age=86400, immutable",
        Vary: "Cookie",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    if (error instanceof Error && error.message === "图片路径不合法") {
      return jsonError("图片路径不合法", 400);
    }
    return handleRouteError(error);
  }
}
