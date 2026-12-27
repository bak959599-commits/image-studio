import { NextRequest, NextResponse } from "next/server";
import { requireAdmin } from "@/lib/auth";
import { handleRouteError, readJson } from "@/lib/http";
import { addCodes, LineProblemsError } from "@/lib/redeem";
import { addCodesSchema } from "@/lib/redeem-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 5000 行、每行 100 多个字符也放得下 */
const maxBodyBytes = 1024 * 1024;

/** 手动添加，每行一张“卡密,积分”。有问题的行逐行列出，一张都不保存 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const admin = requireAdmin(request);
    const input = addCodesSchema.parse(await readJson(request, { maxBytes: maxBodyBytes }));
    return NextResponse.json({ batch: await addCodes(admin.id, input) }, { status: 201 });
  } catch (error) {
    if (error instanceof LineProblemsError) {
      return NextResponse.json({ error: error.message, code: error.publicCode, counts: error.counts, problems: error.problems }, { status: error.status });
    }
    return handleRouteError(error);
  }
}
