"use client";

import { createContext, useContext, useEffect, useLayoutEffect, useRef } from "react";
import type { ReactNode, RefObject } from "react";
import { X } from "lucide-react";
import clsx from "clsx";
import { FloatingFeedback } from "@/components/action-feedback";
import { AreaIcon } from "@/components/tone";
import type { Area } from "@/components/tone";
import { returnFocus } from "@/components/ui/return-focus";

const ButtonOnly = createContext<RefObject<boolean> | null>(null);

/**
 * 放在 Drawer 的内容里：点背景不再关闭，只能用里面的按钮。用于只显示这一次的结果，免得双击或误点时丢掉。
 * Esc 仍能关闭，因此内容要能从别处找回；不能找回的要用 locked。
 */
export function CloseByButtonOnly() {
  const isOn = useContext(ButtonOnly);
  useLayoutEffect(() => {
    if (!isOn) {
      return;
    }
    isOn.current = true;
    return () => {
      isOn.current = false;
    };
  }, [isOn]);
  return null;
}

/** 打开时浏览器会聚焦第一个能聚焦的，也就是“关闭”。里面有标了 data-autofocus 的就聚焦它 */
function show(dialog: HTMLDialogElement): void {
  dialog.showModal();
  dialog.querySelector<HTMLElement>("[data-autofocus]:not(:disabled)")?.focus();
}

/** 从右侧滑出的面板；手机上从底部滑出，占满宽度。用原生 dialog 处理焦点、Esc 和背景遮挡 */
export function Drawer({ open, title, area, actions, footer, wide = false, center = false, locked = false, onClose, children }: {
  open: boolean;
  title: string;
  /** 所属栏目，标题前显示它的图标 */
  area?: Area;
  actions?: ReactNode;
  /** 固定在底部的操作 */
  footer?: ReactNode;
  /** 表单较大时使用 */
  wide?: boolean;
  /** 桌面上居中显示，用于内容较短、需要确认的操作；手机上仍从底部滑出 */
  center?: boolean;
  /** 暂时不能关闭：正在提交，或里面的内容关掉就再也看不到 */
  locked?: boolean;
  onClose: () => void;
  children: ReactNode;
}) {
  const dialogRef = useRef<HTMLDialogElement | null>(null);
  const buttonOnly = useRef(false);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!open || !dialog) {
      return;
    }
    if (!dialog.open) {
      show(dialog);
    }
    return () => {
      dialog.close(); // 按 Esc 时已经关了，再关一次没有影响
      returnFocus();
    };
  }, [open]);

  return (
    <dialog
      ref={dialogRef}
      className={clsx("drawer", wide && "wide", center && "center")}
      aria-label={title}
      // React 会把里层弹窗的 close、cancel 冒泡到外层，只处理自己的
      onClose={(event) => {
        if (event.target !== event.currentTarget) {
          return;
        }
        if (locked) {
          show(event.currentTarget); // 连按两次 Esc，浏览器会不理会上面的阻止，直接关掉
        } else {
          onClose();
        }
      }}
      onCancel={(event) => {
        if (locked && event.target === event.currentTarget) {
          event.preventDefault(); // Esc
        }
      }}
      onClick={(event) => {
        if (event.target === event.currentTarget && !locked && !buttonOnly.current) {
          onClose(); // 点击背景
        }
      }}
    >
      {open ? (
        <div className="drawer-body">
          <div className="panel-header">
            <h2>{area ? <AreaIcon area={area} /> : null}{title}</h2>
            <div className="drawer-actions">
              {actions}
              <button className="icon-button ghost" type="button" onClick={onClose} disabled={locked} aria-label="关闭">
                <X size={18} aria-hidden="true" />
              </button>
            </div>
          </div>
          <div className="drawer-content"><ButtonOnly.Provider value={buttonOnly}>{children}</ButtonOnly.Provider></div>
          {footer ? <div className="drawer-footer">{footer}</div> : null}
          {/* 模态面板会盖住页面上的浮动提示，在这里再放一份 */}
          <FloatingFeedback />
        </div>
      ) : null}
    </dialog>
  );
}
