import { NextRequest } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { exportCodes } from "@/lib/redeem";
import { exportCodesSchema } from "@/lib/redeem-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 导出为文件。会留下记录并标记导出时间，因此用 POST，别的网站也不能替管理员触发 */
export async function POST(request: NextRequest): Promise<Response> {
  try {
    const admin = requireAdmin(request);
    const input = exportCodesSchema.parse(await readJson(request));
    const { content, count, exportId, skipped } = exportCodes(admin.id, input);
    const [type, extension] = input.format === "csv" ? ["text/csv", "csv"] : ["text/plain", "txt"];
    return new Response(content, {
      headers: {
        "Content-Type": `${type}; charset=utf-8`,
        "Content-Disposition": `attachment; filename="redeem-codes-${new Date().toISOString().slice(0, 10)}.${extension}"`,
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "X-Total-Count": String(count),
        "X-Export-Id": exportId,
        "X-Skipped-Count": String(skipped),
      },
    });
  } catch (error) {
    return handleRouteError(error);
  }
}
