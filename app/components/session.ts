// 登录失效、换账号时的跳转。登录后回到原来的页面，见 lib/next-url.ts
import { ApiError, apiJson, errorText, isUncertain } from "@/components/client-api";
import { payingOrder } from "@/components/recharge/paying-order";
import { leaveWithoutAsking } from "@/components/ui/use-unsaved-guard";

const noticeKey = "login-notice";

/** 登录页的地址，登录后回到 path */
export function loginHref(path: string): string {
  return path === "/" ? "/login" : `/login?next=${encodeURIComponent(path)}`;
}

const currentPath = (): string => window.location.pathname + window.location.search;

/** 登录已经失效：带着原因去登录页 */
function leaveForLogin(reason: string): void {
  try {
    window.sessionStorage.setItem(noticeKey, reason);
  } catch {
    // 浏览器不允许存储时，只是登录页上没有这句说明
  }
  leaveWithoutAsking(); // 登录已经没了，没保存的内容怎样都提交不了
  window.location.href = loginHref(currentPath());
}

/** 登录页显示一次“为什么要重新登录” */
export function takeLoginNotice(): string {
  try {
    const notice = window.sessionStorage.getItem(noticeKey) ?? "";
    window.sessionStorage.removeItem(noticeKey);
    return notice;
  } catch {
    return "";
  }
}

/** 退出当前账号，换一个账号登录后回到这个页面。退出失败时抛出错误，停在原页 */
export async function switchAccount(): Promise<void> {
  await apiJson("/api/auth/logout", { method: "POST" });
  payingOrder.clear();
  window.location.href = loginHref(currentPath());
}

/**
 * 操作失败后要显示的文字。登录已经失效时同时转到登录页；管理员权限刚被取消时刷新页面。
 * uncertain 是不知道做成了没有时的说法，见 isUncertain。会改动内容的操作都要给，写明可能已经做了、到哪里看
 */
export function reportFailure(caught: unknown, failure: string, uncertain?: string): string {
  const text = uncertain !== undefined && isUncertain(caught) ? uncertain : errorText(caught, failure);
  if (caught instanceof ApiError && caught.status === 401) {
    leaveForLogin(text);
  } else if (caught instanceof ApiError && caught.code === "forbidden") {
    window.location.reload();
  }
  return text;
}
