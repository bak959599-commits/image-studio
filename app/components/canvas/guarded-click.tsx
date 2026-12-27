"use client";

import { useEffect, useRef } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import { repeatGuardMs } from "@/components/action-lock";

/** 按住回车或空格不放时，浏览器会不停地触发点击。会扣费的按钮只认第一下 */
export function ignoreHeldKey(event: KeyboardEvent): void {
  if (event.repeat && (event.key === "Enter" || event.key === " ")) {
    event.preventDefault();
  }
}

interface ConfirmButtonProps {
  children: ReactNode;
  className: string;
  disabled?: boolean;
  onConfirm: () => void;
}

/**
 * 第二步的确认按钮。它往往就出现在第一步按钮的位置，双击的第二下会直接点到它，等于没有确认，
 * 所以刚出现的一小段时间内不接受点击。出现时接过焦点，用键盘的人可以接着操作。
 */
export function ConfirmButton({ children, className, disabled = false, onConfirm }: ConfirmButtonProps) {
  const buttonRef = useRef<HTMLButtonElement>(null);
  const shownAt = useRef(0);
  useEffect(() => {
    shownAt.current = performance.now();
    buttonRef.current?.focus({ preventScroll: true });
  }, []);
  return (
    <button
      ref={buttonRef}
      className={className}
      type="button"
      aria-disabled={disabled}
      onKeyDown={ignoreHeldKey}
      onClick={() => (disabled || performance.now() - shownAt.current < repeatGuardMs ? undefined : onConfirm())}
    >
      {children}
    </button>
  );
}
