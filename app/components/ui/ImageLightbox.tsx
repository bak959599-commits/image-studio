"use client";

/* eslint-disable @next/next/no-img-element */
import { useEffect } from "react";
import type { ReactNode } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import clsx from "clsx";

/** 看大图：完整显示，不裁切。children 是图片下方的说明和操作 */
export function ImageLightbox({ image, onClose, children }: {
  image: { url: string; prompt: string };
  onClose: () => void;
  children?: ReactNode;
}) {
  useEffect(() => {
    function handleKeyDown(event: KeyboardEvent): void {
      if (event.key === "Escape") {
        onClose();
      }
    }
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [onClose]);

  // 会话栏是尺寸容器，在部分浏览器里会成为 fixed 的定位基准，因此放到 body 下
  return createPortal(
    <div className={clsx("image-lightbox-backdrop", children && "with-info")} role="dialog" aria-modal="true" aria-label="查看大图" onClick={onClose}>
      <button className="icon-button image-lightbox-close" type="button" onClick={onClose} aria-label="关闭大图">
        <X size={20} aria-hidden="true" />
      </button>
      <div
        className="image-lightbox"
        onClick={(event) => {
          if (event.target !== event.currentTarget) {
            event.stopPropagation(); // 点图片和说明不关闭，点四周的空白才关闭
          }
        }}
      >
        <img src={image.url} alt={image.prompt} />
        {children ? <div className="image-lightbox-info">{children}</div> : null}
      </div>
    </div>,
    document.body,
  );
}
