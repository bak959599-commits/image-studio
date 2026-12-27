import { NextRequest } from "next/server";
import { describeError, readBodyWithLimit, RequestTooLargeError } from "@/lib/http";
import { handleNotice } from "@/lib/recharge-check";
import { recordUnrecognizedBody } from "@/lib/recharge-settle";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const maxBodyBytes = 16 * 1024;

/** 平台只认正文里有没有 success；失败的原因一律不说明，管理员可以在后台查看 */
function reply(status: number, text: "success" | "fail"): Response {
  return new Response(text, { status, headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" } });
}

async function respond(params: URLSearchParams): Promise<Response> {
  try {
    return (await handleNotice(params)) ? reply(200, "success") : reply(400, "fail");
  } catch (error) {
    // 例如数据库繁忙或磁盘写满：平台稍后会重发。只记订单号，不记完整地址
    const orderNo = params.get("out_trade_no") ?? "";
    console.error(`recharge notice failed: ${describeError(error)}${/^\d{32}$/.test(orderNo) ? `; order ${orderNo}` : ""}`);
    return reply(500, "fail");
  }
}

/** 支付平台的异步通知：公开接口，不需要登录，也不检查请求来源。签名有效还要向平台核对，见 handleNotice */
export function GET(request: NextRequest): Promise<Response> {
  return respond(request.nextUrl.searchParams);
}

/** 协议规定用 GET；部分兼容平台用表单 POST 发送同样的参数，或把参数留在地址里 */
export async function POST(request: NextRequest): Promise<Response> {
  let body: Uint8Array;
  try {
    body = await readBodyWithLimit(request, maxBodyBytes, "请求过大");
  } catch (error) {
    // 任何人都能发来，不写日志，否则真正的故障会被淹没；连接中断时平台会重发
    return reply(error instanceof RequestTooLargeError ? error.status : 400, "fail");
  }
  const form = new URLSearchParams(new TextDecoder().decode(body));
  if (form.has("sign")) {
    return respond(form); // 只用正文，不与地址里的参数合并：两边混在一起可以改变签名的含义
  }
  if (!request.nextUrl.searchParams.has("sign") && body.byteLength > 0) {
    try {
      recordUnrecognizedBody({ format: request.headers.get("content-type") ?? "", bytes: body.byteLength });
    } catch (error) {
      console.error(`recharge notice failed: ${describeError(error)}`);
    }
  }
  return respond(request.nextUrl.searchParams);
}
