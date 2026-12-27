"use client";

import { useLayoutEffect, useRef } from "react";
import type { TextareaHTMLAttributes } from "react";
import clsx from "clsx";

type WrapInputProps = Omit<TextareaHTMLAttributes<HTMLTextAreaElement>, "onChange" | "rows" | "value"> & {
  value: string;
  onChange: (value: string) => void;
};

/** 单行内容的输入框，但文字较长时自动换行并增高，不会只露出一截。不接受换行；回车与普通输入框一样提交表单 */
export function WrapInput({ className, onChange, onKeyDown, value, ...rest }: WrapInputProps) {
  const ref = useRef<HTMLTextAreaElement | null>(null);

  useLayoutEffect(() => {
    const box = ref.current;
    if (!box) {
      return;
    }
    const fit = (): void => {
      box.style.height = "auto";
      box.style.height = `${box.scrollHeight + box.offsetHeight - box.clientHeight}px`;
    };
    fit();
    let width = box.clientWidth;
    const observer = new ResizeObserver(() => {
      if (box.clientWidth !== width) {
        width = box.clientWidth;
        fit();
      }
    });
    observer.observe(box);
    return () => observer.disconnect();
  }, [rest.placeholder, value]);

  return (
    <textarea
      {...rest}
      ref={ref}
      className={clsx("input wrap-input", className)}
      rows={1}
      value={value}
      onChange={(event) => onChange(event.target.value.replace(/\s*[\r\n]+\s*/g, " "))}
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.key === "Enter" && !event.nativeEvent.isComposing) {
          event.preventDefault();
          if (event.repeat) {
            return; // 按住不放只算一次
          }
          // 与原生输入框按回车一样，相当于点提交按钮。不用 form.requestSubmit：Safari 16 才有
          event.currentTarget.form?.querySelector<HTMLButtonElement>('button[type="submit"]')?.click();
        }
      }}
    />
  );
}
