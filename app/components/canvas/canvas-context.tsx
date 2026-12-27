"use client";

import { createContext, useContext } from "react";
import type { CanvasSession } from "./session";

interface CanvasView {
  session: CanvasSession;
  /** 正在改文字的便签或分组框 */
  editingId: string | null;
  setEditingId: (id: string | null) => void;
}

export const CanvasViewContext = createContext<CanvasView | null>(null);

export function useCanvasView(): CanvasView {
  const view = useContext(CanvasViewContext);
  if (!view) {
    throw new Error("画布节点只能在画布里使用");
  }
  return view;
}
