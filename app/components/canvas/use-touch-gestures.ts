"use client";

import type { Viewport } from "@xyflow/react";
import { useEffect, useRef, type RefObject } from "react";

const longPressMs = 450;
const longPressSlop = 8;

interface TouchGestureOptions {
  getViewport: () => Viewport;
  setViewport: (viewport: Viewport) => void;
  minZoom: number;
  maxZoom: number;
  onLongPress: (nodeId: string) => void;
}

/**
 * 补上库在触摸屏上缺的两件事：
 * 1. 双指缩放时只要有一根手指落在节点上，库就不处理（节点带 nopan）。图片铺满屏幕时，手机上等于不能缩放。
 * 2. 没有修饰键，不能多选。长按节点切换它的选中状态。
 * 两根手指都在空白处时不插手，仍由库处理。
 */
export function useTouchGestures(rootRef: RefObject<HTMLElement | null>, options: TouchGestureOptions): void {
  const latest = useRef(options);
  useEffect(() => {
    latest.current = options;
  });

  useEffect(() => {
    const root = rootRef.current;
    if (!root) {
      return;
    }
    let pinch: { distance: number; zoom: number; anchor: { x: number; y: number } } | null = null;
    /** 接管过一次捏合后，直到手指全部离开都不再把移动交给库，否则剩下的那根手指会让节点或画布跳一下 */
    let swallow = false;
    let pressTimer: number | undefined;
    let pressAt = { x: 0, y: 0 };
    let pressed = false;
    let ignoreClickUntil = 0;

    const cancelPress = (): void => window.clearTimeout(pressTimer);
    const measure = (touches: TouchList) => {
      const rect = root.getBoundingClientRect();
      const [a, b] = [touches[0], touches[1]];
      return {
        distance: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1,
        x: (a.clientX + b.clientX) / 2 - rect.left,
        y: (a.clientY + b.clientY) / 2 - rect.top,
      };
    };

    const onStart = (event: TouchEvent): void => {
      cancelPress();
      ignoreClickUntil = 0; // 新的一次触摸，它的 click 是有效的
      if (event.touches.length === 1) {
        const target = event.target as Element;
        const nodeId = target.closest(".nodrag") ? null : target.closest(".react-flow__node")?.getAttribute("data-id");
        if (nodeId) {
          pressAt = { x: event.touches[0].clientX, y: event.touches[0].clientY };
          pressTimer = window.setTimeout(() => {
            pressed = true;
            latest.current.onLongPress(nodeId);
          }, longPressMs);
        }
        return;
      }
      const onNode = Array.from(event.touches).some((touch) => (touch.target as Element).closest?.(".nopan"));
      if (event.touches.length !== 2 || !onNode) {
        return;
      }
      const viewport = latest.current.getViewport();
      const { distance, x, y } = measure(event.touches);
      pinch = { distance, zoom: viewport.zoom, anchor: { x: (x - viewport.x) / viewport.zoom, y: (y - viewport.y) / viewport.zoom } };
      swallow = true;
      event.preventDefault();
      event.stopPropagation();
    };

    const onMove = (event: TouchEvent): void => {
      const [touch] = event.touches;
      if (Math.hypot(touch.clientX - pressAt.x, touch.clientY - pressAt.y) > longPressSlop) {
        cancelPress();
      }
      if (!swallow) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (pinch && event.touches.length === 2) {
        const { minZoom, maxZoom, setViewport } = latest.current;
        const { distance, x, y } = measure(event.touches);
        const zoom = Math.min(maxZoom, Math.max(minZoom, (pinch.zoom * distance) / pinch.distance));
        setViewport({ x: x - pinch.anchor.x * zoom, y: y - pinch.anchor.y * zoom, zoom });
      }
    };

    // 松手事件要照常传给库，它靠这个收尾
    const onEnd = (event: TouchEvent): void => {
      cancelPress();
      pinch = null;
      if (pressed) {
        pressed = false;
        ignoreClickUntil = performance.now() + 400;
      }
      if (event.touches.length === 0) {
        swallow = false;
      }
    };

    // 长按松手后浏览器可能补一次 click，会把刚切换的选中又改掉
    const onClick = (event: MouseEvent): void => {
      if (performance.now() < ignoreClickUntil) {
        event.stopPropagation();
      }
    };

    // 安卓长按图片会弹出浏览器自己的“保存图片”菜单；iOS 用 CSS 的 -webkit-touch-callout 关掉
    const onContextMenu = (event: MouseEvent): void => {
      if ((event as PointerEvent).pointerType === "touch") {
        event.preventDefault();
      }
    };

    const capture = { capture: true, passive: false };
    root.addEventListener("contextmenu", onContextMenu);
    root.addEventListener("click", onClick, true);
    root.addEventListener("touchstart", onStart, capture);
    root.addEventListener("touchmove", onMove, capture);
    root.addEventListener("touchend", onEnd, capture);
    root.addEventListener("touchcancel", onEnd, capture);
    return () => {
      cancelPress();
      root.removeEventListener("click", onClick, true);
      root.removeEventListener("contextmenu", onContextMenu);
      root.removeEventListener("touchstart", onStart, capture);
      root.removeEventListener("touchmove", onMove, capture);
      root.removeEventListener("touchend", onEnd, capture);
      root.removeEventListener("touchcancel", onEnd, capture);
    };
  }, [rootRef]);
}
