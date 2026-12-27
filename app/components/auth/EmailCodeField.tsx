"use client";

import { useEffect, useRef, useState } from "react";
import { createActionLock } from "@/components/action-lock";
import { FeedbackField } from "@/components/action-feedback";
import type { useActionFeedback } from "@/components/action-feedback";
import { ApiError, apiJson, errorText } from "@/components/client-api";
import { emailCodeRules } from "@/lib/mail-types";
import { codeSeconds, readCodeInput, registerField } from "./register-fields";

type Report = ReturnType<typeof useActionFeedback>["report"];

interface EmailCodeFieldProps {
  email: string;
  value: string;
  onChange: (value: string) => void;
  /** 打开页面之后管理员关闭了验证码：这一格是必填的，要收起来才能注册 */
  onNotNeeded: () => void;
  report: Report;
}

/** 注册表单里的“验证码”一格，以及向 email 发送验证码的按钮 */
export function EmailCodeField({ email, value, onChange, onNotNeeded, report }: EmailCodeFieldProps) {
  const [lock] = useState(() => createActionLock());
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [sending, setSending] = useState(false);
  /** 刚才发给了谁，几点之后才能再发。换了邮箱不用等 */
  const [sent, setSent] = useState<{ email: string; until: number } | null>(null);
  const [now, setNow] = useState(0);
  const address = email.trim().toLowerCase();
  const wait = sent?.email === address ? Math.max(0, Math.ceil((sent.until - now) / 1_000)) : 0;

  useEffect(() => {
    if (wait === 0) {
      return;
    }
    const timer = window.setTimeout(() => setNow(performance.now()), 250);
    return () => window.clearTimeout(timer);
  }, [wait, now]);

  const startWaiting = (seconds: number): void => {
    setNow(performance.now());
    setSent({ email: address, until: performance.now() + seconds * 1_000 });
  };

  async function send(): Promise<void> {
    if (address === "") {
      report({ anchor: "email-code", tone: "error", text: "请先填写邮箱", field: "email" });
      return;
    }
    if (!lock.acquire("send")) {
      return;
    }
    setSending(true);
    report(null);
    try {
      const { resendAfterSeconds } = await apiJson<{ resendAfterSeconds: number }>("/api/auth/register/code", { method: "POST", body: JSON.stringify({ email: address }) });
      startWaiting(resendAfterSeconds);
      report({ anchor: "email-code", tone: "success", text: `验证码已发到 ${address}，${emailCodeRules.minutes} 分钟内有效。没有收到时，请看看垃圾邮件。`, field: "emailCode" });
      inputRef.current?.focus({ preventScroll: true });
    } catch (caught) {
      const { code, status } = caught instanceof ApiError ? caught : { code: null, status: 0 };
      const text = errorText(caught, "验证码没有发送成功");
      if (code === "email_code_disabled") {
        onNotNeeded();
        report({ anchor: "email-code", tone: "success", text, field: "email" });
        return;
      }
      const seconds = codeSeconds(caught);
      if (seconds > 0) {
        startWaiting(seconds);
      }
      report({ anchor: "email-code", tone: "error", text, field: registerField(code, status === 400 ? "email" : "emailCode") });
    } finally {
      lock.release("send");
      setSending(false);
    }
  }

  return (
    <FeedbackField name="emailCode">
      <div className="field">
        <label htmlFor="emailCode">邮箱验证码</label>
        <div className="field-with-button">
          <input
            ref={inputRef}
            id="emailCode"
            className="input"
            inputMode="numeric"
            autoComplete="one-time-code"
            placeholder={`${emailCodeRules.digits} 位数字`}
            value={value}
            onChange={(event) => onChange(readCodeInput(event.target.value))}
            required
          />
          <button className="button" type="button" onClick={() => void send()} disabled={sending || wait > 0}>
            {sending ? "正在发送" : wait > 0 ? `${wait} 秒后可重发` : sent ? "重新发送" : "发送验证码"}
          </button>
        </div>
      </div>
    </FeedbackField>
  );
}
