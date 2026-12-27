import { ApiError, errorText } from "@/components/client-api";

/** 请管理员或用户输入登录密码，problem 是上一次没有通过的原因；取消时返回 null */
export type AskPassword = (problem: string) => Promise<string | null>;

export const needsPassword = (caught: unknown): boolean => caught instanceof ApiError && caught.code === "password_required";

/** 留在密码框里提示，可以再试：输错了，或者正在登录的人太多、根本没有校验 */
const canRetry = (caught: unknown): boolean =>
  caught instanceof ApiError && (caught.code === "password_incorrect" || caught.code === "password_required" || caught.status === 429);

/**
 * 先不带密码提交；服务端说需要密码时才询问，填好后重发同一个请求。输错可以重试，密码不保存。
 * 取消时返回 null。其他错误（包括输错太多次、登录已失效）原样抛出。
 * askFirst 用于一定需要密码的操作：不必先试一次。
 */
export async function confirmWithPassword<T>(
  send: (currentPassword?: string) => Promise<T>,
  ask: AskPassword,
  { askFirst = false }: { askFirst?: boolean } = {},
): Promise<{ value: T } | null> {
  let problem = "";
  if (!askFirst) {
    try {
      return { value: await send() };
    } catch (caught) {
      if (!needsPassword(caught)) {
        throw caught;
      }
    }
  }
  for (;;) {
    const password = await ask(problem);
    if (password === null) {
      return null;
    }
    try {
      return { value: await send(password) };
    } catch (caught) {
      if (!canRetry(caught)) {
        throw caught;
      }
      problem = errorText(caught, "没有确认成功");
    }
  }
}
