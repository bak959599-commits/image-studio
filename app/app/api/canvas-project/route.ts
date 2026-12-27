import { NextRequest, NextResponse } from "next/server";
import { canvasVersion, getCanvasProject, saveCanvasProject, toPublicCanvasProject } from "@/lib/db";
import { requireUser } from "@/lib/auth";
import { handleRouteError, jsonError, readJson } from "@/lib/http";
import { saveCanvasProjectSchema } from "@/lib/validation";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const maxCanvasSnapshotBytes = 5 * 1024 * 1024;

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const user = requireUser(request);
    return NextResponse.json({ project: toPublicCanvasProject(getCanvasProject(user.id), user.id) });
  } catch (error) {
    return handleRouteError(error);
  }
}

export async function PUT(request: NextRequest): Promise<NextResponse> {
  try {
    const user = requireUser(request);
    const body = await readJson(request, { maxBytes: maxCanvasSnapshotBytes * 2, tooLarge: "画布内容过大，请先删除不需要的素材后再保存" });
    const { baseVersion, format, name, ownerId, snapshot } = saveCanvasProjectSchema.parse(body);
    if (baseVersion === undefined || format === undefined || ownerId === undefined) {
      // 升级前就开着的旧页面不带这几项。它存的是新页面打不开的旧格式，接受了就会盖掉新画布
      return jsonError("画布已经升级，这次没有保存。请刷新页面后再编辑", 428, "canvas_page_outdated");
    }
    if (ownerId !== user.id) {
      // 同一个浏览器换了账号，之前开着的页面会带着新账号的登录状态来保存。必须先于版本判断：两边都没有画布时版本都是 null
      return jsonError("当前登录的账号已经换了，这次没有保存", 412, "canvas_owner_changed");
    }
    const snapshotJson = JSON.stringify(snapshot);
    if (new TextEncoder().encode(snapshotJson).length > maxCanvasSnapshotBytes) {
      return jsonError("画布内容过大，请先删除不需要的素材后再保存", 413);
    }

    const { project, saved } = saveCanvasProject({ userId: user.id, baseVersion, format, name, snapshot });
    if (!saved) {
      const current = { version: canvasVersion(project), format: project?.snapshot_format ?? null, updatedAt: project?.updated_at ?? null };
      return NextResponse.json({ error: "画布已在别处更新，这次没有保存", code: "canvas_conflict", current }, { status: 409 });
    }
    return NextResponse.json({ project: toPublicCanvasProject(project, user.id) });
  } catch (error) {
    return handleRouteError(error);
  }
}
