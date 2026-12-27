import { ApiError, apiJson, isUncertain } from "@/components/client-api";
import type { CurrentUser } from "@/lib/types";

/**
 * 提交之前确认登录的还是页面上写的这个人：打开页面之后，别的标签页可能换过账号，钱或积分会到现在登录的人名下。
 * 不是同一个人时刷新页面上的名字，并抛出说明。
 */
export async function assertSameAccount(shownUserId: string | undefined, refreshAccount: () => void, label: string): Promise<void> {
  const { user } = await apiJson<{ user: CurrentUser | null }>("/api/auth/me").catch((caught: unknown) => {
    // 这时还什么都没有提交，不能让用户以为可能已经做了
    throw isUncertain(caught) ? new ApiError("连不上服务器，还没有提交，请稍后再试", 0) : caught;
  });
  if (user?.id !== shownUserId) {
    refreshAccount();
    throw new ApiError(`当前登录的账号已经变了，请看清“${label}”后面的名字再提交`, 409);
  }
}
