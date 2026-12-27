import { setTimeout as wait } from "node:timers/promises";
import { NextRequest } from "next/server";
import { describeError } from "@/lib/http";
import { handleReturn } from "@/lib/recharge-check";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

/** 向平台查单最长 8 秒，不让用户一直对着空白页；超过后先跳转，查单在后台继续，确认付款仍会到账 */
const maxWaitMs = 3_000;

/**
 * 付款后浏览器跳回这里。验签通过后向平台查一次单，因此通知晚到时用户也能立即看到结果。
 * 是否成功不写在地址里：结果页只根据登录用户自己的订单状态显示。
 */
export async function GET(request: NextRequest): Promise<Response> {
  const params = request.nextUrl.searchParams;
  const orderNo = /^\d{32}$/.exec(params.get("out_trade_no") ?? "")?.[0] ?? "";
  const work = handleReturn(params).catch((error: unknown) => {
    console.error(`recharge return failed: ${describeError(error)}${orderNo ? `; order ${orderNo}` : ""}`);
  });
  await Promise.race([work, wait(maxWaitMs, undefined, { ref: false })]);
  // 相对地址：不使用请求里的 Host，也不会跳到站外
  // 没有订单号时带上标记，界面据此区分“刚从平台回来”和“用户自己打开充值页”
  const location = orderNo ? `/recharge?order=${orderNo}` : "/recharge?returned=1";
  return new Response(null, { status: 303, headers: { Location: location, "Cache-Control": "no-store" } });
}
