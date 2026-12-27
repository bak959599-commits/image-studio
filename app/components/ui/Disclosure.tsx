"use client";

import { useEffect, useId, useRef, useState } from "react";
import type { KeyboardEvent, ReactNode } from "react";
import clsx from "clsx";

/** 点击按钮展开的小面板。Esc、点击外部、焦点离开或点击面板里的链接后关闭 */
export function Disclosure({ className, buttonClassName, label, button, children }: {
  className?: string;
  buttonClassName?: string;
  /** 按钮文字不足以说明用途时使用 */
  label?: string;
  button: ReactNode;
  children: ReactNode;
}) {
  const panelId = useId();
  const rootRef = useRef<HTMLDivElement | null>(null);
  const buttonRef = useRef<HTMLButtonElement | null>(null);
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!open) {
      return;
    }
    const closeOutside = (event: PointerEvent): void => {
      if (event.target instanceof Node && !rootRef.current?.contains(event.target)) {
        setOpen(false);
      }
    };
    document.addEventListener("pointerdown", closeOutside, true);
    return () => document.removeEventListener("pointerdown", closeOutside, true);
  }, [open]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key === "Escape" && open) {
      setOpen(false);
      buttonRef.current?.focus();
      return;
    }
    const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
    const links = Array.from(document.getElementById(panelId)?.querySelectorAll<HTMLElement>("a, button") ?? []);
    if (!open || step === 0 || links.length === 0) {
      return;
    }
    event.preventDefault();
    const current = links.indexOf(document.activeElement as HTMLElement);
    const next = current < 0 ? (step > 0 ? 0 : links.length - 1) : (current + step + links.length) % links.length;
    links[next].focus();
  }

  return (
    <div
      ref={rootRef}
      className={clsx("disclosure", className)}
      onKeyDown={handleKeyDown}
      onBlur={(event) => {
        if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget)) {
          setOpen(false);
        }
      }}
    >
      <button
        ref={buttonRef}
        className={buttonClassName}
        type="button"
        aria-label={label}
        aria-expanded={open}
        aria-controls={panelId}
        onClick={() => setOpen((current) => !current)}
      >
        {button}
      </button>
      <div
        id={panelId}
        className="disclosure-panel"
        hidden={!open}
        onClick={(event) => {
          if (event.target instanceof Element && event.target.closest("a")) {
            setOpen(false);
          }
        }}
      >
        {children}
      </div>
    </div>
  );
}
