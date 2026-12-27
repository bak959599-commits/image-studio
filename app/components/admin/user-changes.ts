// 账号管理的提交规则：只提交改过的字段；批量操作里涉及管理员的逐个确认。不依赖界面，便于测试。
import { ApiError } from "@/components/client-api";
import { needsPassword } from "@/components/password-flow";
import type { AskPassword } from "@/components/password-flow";
import type { PublicUser } from "@/lib/types";

type Editable = Pick<PublicUser, "name" | "role" | "status" | "groupId" | "quotaOverride">;
/** monthlyQuota 是接口里的名字；null 表示跟随分组额度 */
export type UserPatch = Partial<Pick<PublicUser, "name" | "role" | "status" | "groupId">> & { monthlyQuota?: number | null };

/** 一行里改过、还没有保存的字段 */
export function userPatch(saved: Editable, draft: Editable): UserPatch {
  return {
    ...(draft.name !== saved.name ? { name: draft.name } : {}),
    ...(draft.role !== saved.role ? { role: draft.role } : {}),
    ...(draft.status !== saved.status ? { status: draft.status } : {}),
    ...(draft.groupId !== saved.groupId ? { groupId: draft.groupId } : {}),
    ...(draft.quotaOverride !== saved.quotaOverride ? { monthlyQuota: draft.quotaOverride } : {}),
  };
}

/** 这一行保存了一部分（例如只改了状态）之后：采用服务端返回的内容，保留其他还没有保存的修改 */
export function keepDraft<U extends Editable>(savedBefore: U, draft: U, savedNow: U, submitted: UserPatch): U {
  const { monthlyQuota, ...rest } = userPatch(savedBefore, draft);
  const next = { ...savedNow, ...rest, ...(monthlyQuota === undefined ? {} : { quotaOverride: monthlyQuota }) };
  for (const field of Object.keys(submitted) as Array<keyof UserPatch>) {
    if (field === "monthlyQuota") {
      next.quotaOverride = savedNow.quotaOverride;
    } else {
      Object.assign(next, { [field]: savedNow[field] });
    }
  }
  return next;
}

export interface BatchResult<U> {
  done: U[];
  failed: Array<{ user: U; caught: unknown }>;
  /** 取消了密码确认，或中途停下，没有处理 */
  skipped: U[];
  /** 中途停下的原因 */
  stoppedBy: unknown;
}

/** 继续提交只会得到同样的结果，或者白白用掉错误次数 */
const mustStop = (caught: unknown): boolean =>
  caught instanceof ApiError && (caught.code === "password_incorrect" || caught.status === 401 || caught.status === 429);

/**
 * 逐个提交。先都不带密码；需要密码的（由服务端判断）集中起来只问一次，再一个接一个重发。
 * 第一个说密码不对的就停下：输错次数按登录累计，10 次后这个登录会失效。
 */
export async function updateMany<U>(users: U[], send: (user: U, currentPassword?: string) => Promise<unknown>, ask: (count: number) => ReturnType<AskPassword>): Promise<BatchResult<U>> {
  const result: BatchResult<U> = { done: [], failed: [], skipped: [], stoppedBy: null };
  const protectedUsers: U[] = [];

  async function run(queue: U[], password?: string): Promise<boolean> {
    for (const [index, user] of queue.entries()) {
      try {
        await send(user, password);
        result.done.push(user);
      } catch (caught) {
        if (password === undefined && needsPassword(caught)) {
          protectedUsers.push(user);
        } else if (mustStop(caught)) {
          result.stoppedBy = caught;
          result.skipped.push(...queue.slice(index));
          return false;
        } else {
          result.failed.push({ user, caught });
        }
      }
    }
    return true;
  }

  const finished = await run(users);
  if (!finished) {
    result.skipped.unshift(...protectedUsers);
    return result;
  }
  if (protectedUsers.length > 0) {
    const password = await ask(protectedUsers.length);
    if (password === null) {
      result.skipped.push(...protectedUsers);
    } else {
      await run(protectedUsers, password);
    }
  }
  return result;
}

/** 本站的订单号：14 位时间加 18 位随机数字。备注里只有一个时返回它 */
export function orderNoIn(note: string): string | null {
  // 不用后行断言 (?<!…)：iOS 16.4 之前的 Safari 不认识，整个页面的脚本都会加载失败
  const found = new Set((note.match(/\d+/g) ?? []).filter((digits) => digits.length === 32 && digits.startsWith("20")));
  return found.size === 1 ? [...found][0] : null;
}
