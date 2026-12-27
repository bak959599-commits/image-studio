import { NextResponse } from "next/server";
import { getDb } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const headers = { "Cache-Control": "no-store" };

/** 供容器健康检查使用：无需登录，不返回任何细节 */
export async function GET(): Promise<NextResponse> {
  try {
    getDb().prepare("SELECT 1 FROM app_settings LIMIT 1").get();
    return NextResponse.json({ status: "ok" }, { headers });
  } catch (error) {
    console.error("health check failed:", error instanceof Error ? error.message : error);
    return NextResponse.json({ status: "error" }, { status: 503, headers });
  }
}
