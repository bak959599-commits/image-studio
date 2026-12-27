import { ApiError, errorText, isUncertain } from "@/components/client-api";
import type { RedeemResult } from "@/lib/redeem-types";

export type RedeemOutcome =
  | { kind: "done"; result: RedeemResult }
  /** 这个账号之前已经兑换过这张，积分早就到账：不是失败 */
  | { kind: "already"; text: string }
  | { kind: "failed"; text: string }
  /** 没有收到结果，可能已经到账 */
  | { kind: "unknown"; text: string };

/** 兑换失败时怎么说。服务端的说明原样显示：不存在、已用完、已停用是同一句话，这里也不要猜是哪一种 */
export function describeRedeemFailure(caught: unknown): Exclude<RedeemOutcome, { kind: "done" }> {
  if (isUncertain(caught)) {
    return { kind: "unknown", text: "没有收到结果，可能已经到账。先看页头的余额或消费记录；也可以用同一张卡密再提交一次，不会重复到账。" };
  }
  const text = errorText(caught, "兑换没有成功");
  return { kind: caught instanceof ApiError && caught.code === "already_redeemed" ? "already" : "failed", text };
}

/** 购买链接旁边显示的域名，让用户看清要去哪里；不是 http(s) 地址时返回 null，不显示链接 */
export function shopHost(purchaseUrl: string | null): string | null {
  try {
    const { host, protocol } = new URL(purchaseUrl ?? "");
    return protocol === "https:" || protocol === "http:" ? host : null;
  } catch {
    return null;
  }
}
