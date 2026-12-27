// 注册表单里，错误该标在哪一格，以及验证码输入框的整理。
import { ApiError } from "@/components/client-api";
import { emailCodeRules } from "@/lib/mail-types";

export type RegisterField = "email" | "emailCode";

const fieldOfCode: Record<string, RegisterField> = {
  email_taken: "email",
  email_domain_not_allowed: "email",
  email_rejected: "email",
  email_code_required: "emailCode",
  email_code_wrong: "emailCode",
  email_code_expired: "emailCode",
};

/** 按服务端给的错误代码找到对应的格子，认不出时返回 fallback */
export const registerField = <T>(code: string | null, fallback: T): RegisterField | T => (code !== null && Object.hasOwn(fieldOfCode, code) ? fieldOfCode[code] : fallback);

/** 只留数字：粘贴时常带着空格或整句话；全角数字换成半角 */
export const readCodeInput = (text: string): string => text.normalize("NFKC").replace(/\D+/g, "").slice(0, emailCodeRules.digits);

/** 刚刚发过、还要等几秒才能再发；不是这种错误时为 0 */
export function codeSeconds(caught: unknown): number {
  const seconds = caught instanceof ApiError && caught.code === "email_code_too_soon" ? (caught.body as { resendAfterSeconds?: unknown } | null)?.resendAfterSeconds : 0;
  return typeof seconds === "number" && seconds > 0 ? Math.min(seconds, emailCodeRules.resendSeconds) : 0;
}
