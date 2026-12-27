"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import type { ReactNode } from "react";
import { useAccount } from "@/components/account-context";
import { confirmWithPassword } from "@/components/password-flow";
import type { AskPassword } from "@/components/password-flow";
import { Drawer } from "@/components/ui/Drawer";

interface PromptOptions {
  title: string;
  /** 这次操作会带来什么 */
  description?: ReactNode;
  /** 确认按钮的文字 */
  action?: string;
}

/** 询问时才知道的说明（例如选中了几个管理员）可以这时再给 */
type AskWithNote = (problem: string, description?: ReactNode) => ReturnType<AskPassword>;

/**
 * 需要登录密码的操作都用它。把 dialog 放进页面，再调用：
 *   confirm(说明, (currentPassword) => 请求)   先不带密码提交，需要时弹出密码框；取消时返回 null
 *   withPrompt(说明, (ask) => ...)             自己决定什么时候询问，例如批量操作只问一次
 */
export function usePasswordConfirm() {
  const [prompt, setPrompt] = useState<(PromptOptions & { problem: string; busy: boolean }) | null>(null);
  const answer = useRef<((password: string | null) => void) | null>(null);

  const reply = useCallback((password: string | null) => {
    const resolve = answer.current;
    answer.current = null;
    resolve?.(password);
  }, []);

  useEffect(() => () => reply(null), [reply]);

  const withPrompt = useCallback(async <T,>(options: PromptOptions, run: (ask: AskWithNote) => Promise<T>): Promise<T> => {
    try {
      return await run(
        (problem, description = options.description) =>
          new Promise((resolve) => {
            answer.current = resolve;
            setPrompt({ ...options, description, problem, busy: false });
          }),
      );
    } finally {
      setPrompt(null);
    }
  }, []);

  const confirm = useCallback(
    <T,>(options: PromptOptions & { askFirst?: boolean }, send: (currentPassword?: string) => Promise<T>) =>
      withPrompt(options, (ask) => confirmWithPassword(send, ask, options)),
    [withPrompt],
  );

  const dialog = (
    <Drawer center open={prompt !== null} title={prompt?.title ?? "输入登录密码"} locked={prompt?.busy} onClose={() => reply(null)}>
      {prompt ? (
        <PasswordForm
          {...prompt}
          onCancel={() => reply(null)}
          onSubmit={(password) => {
            setPrompt((current) => current && { ...current, busy: true });
            reply(password);
          }}
        />
      ) : null}
    </Drawer>
  );

  return { confirm, withPrompt, dialog };
}

function PasswordForm({ description, action = "确认", problem, busy, onCancel, onSubmit }: PromptOptions & {
  problem: string;
  busy: boolean;
  onCancel: () => void;
  onSubmit: (password: string) => void;
}) {
  const id = useId();
  const { user } = useAccount();
  const inputRef = useRef<HTMLInputElement | null>(null);
  const [password, setPassword] = useState("");

  // 输错之后从头输入
  useEffect(() => {
    if (!busy) {
      setPassword("");
      inputRef.current?.focus();
    }
  }, [busy, problem]);

  return (
    <form
      className="form-stack"
      onSubmit={(event) => {
        event.preventDefault();
        onSubmit(password);
      }}
    >
      {description ? <div className="dialog-text">{description}</div> : null}
      <div className="field">
        <label htmlFor={id}>你自己的登录密码</label>
        {/* 让密码管理器知道是哪个账号 */}
        <input type="text" name="username" autoComplete="username" value={user?.email ?? ""} readOnly hidden />
        <input
          ref={inputRef}
          id={id}
          className="input"
          type="password"
          autoComplete="current-password"
          data-autofocus="" // 打开时就在这里：焦点在别处时，粘贴的密码会落到页面上
          value={password}
          disabled={busy}
          aria-invalid={problem !== ""}
          aria-describedby={problem ? `${id}-problem` : undefined}
          onChange={(event) => setPassword(event.target.value)}
        />
        {problem ? <span id={`${id}-problem`} className="field-hint error-text" role="alert">{problem}</span> : null}
      </div>
      <div className="dialog-actions">
        <button className="button" type="button" onClick={onCancel} disabled={busy}>取消</button>
        <button className="button primary" type="submit" disabled={busy || password === ""}>{busy ? "正在确认" : action}</button>
      </div>
    </form>
  );
}
