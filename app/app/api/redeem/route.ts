import { NextRequest, NextResponse } from "next/server";
import { requireUser } from "@/lib/auth";
import { handleRouteError, jsonError, readJson } from "@/lib/http";
import { consumeRateLimit, redeemAttempts, redeemFailureAlert } from "@/lib/rate-limit";
import { getRedeemOptions, isBeyondGuessing, isWrongCode, recordGuessing, redeemCode, redeemDisabled } from "@/lib/redeem";
import { redeemSchema } from "@/lib/redeem-schemas";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const maxBodyBytes = 4 * 1024;
/** 不论成败，每个用户每分钟最多提交这么多次 */
const triesPerMinute = 30;

/** 是否开启、购买链接和说明 */
export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    requireUser(request);
    return NextResponse.json(getRedeemOptions());
  } catch (error) {
    return handleRouteError(error);
  }
}

/** 兑换一张卡密，积分进不过期的余额 */
export async function POST(request: NextRequest): Promise<NextResponse> {
  try {
    const user = requireUser(request);
    const { code } = redeemSchema.parse(await readJson(request, { maxBytes: maxBodyBytes }));
    if (!getRedeemOptions().enabled) {
      throw redeemDisabled();
    }
    consumeRateLimit(`redeem-tries:${user.id}`, triesPerMinute, "兑换过于频繁", 60_000);
    const attempts = redeemAttempts(request, user.id);
    if (attempts.waitMinutes !== null && !(attempts.sharedOnly && isBeyondGuessing(user.id, code))) {
      const reason = attempts.sharedOnly ? "你所在的网络短时间内输错次数过多" : "输错次数过多";
      const advice = attempts.sharedOnly ? "，或换个网络（例如手机流量）" : "";
      return jsonError(`${reason}，请约 ${attempts.waitMinutes} 分钟后再试${advice}`, 429, "too_many_failures");
    }
    try {
      return NextResponse.json(redeemCode(user.id, code));
    } catch (error) {
      if (isWrongCode(error) && attempts.failed()) {
        recordGuessing(redeemFailureAlert);
      }
      throw error;
    }
  } catch (error) {
    return handleRouteError(error);
  }
}
