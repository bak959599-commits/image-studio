"use client";

import { useEffect } from "react";
import { listenToCanvasKeys } from "./canvas-keys";
import type { KeyOptions } from "./canvas-keys";
import type { CanvasCommands } from "./commands";

/** 画布打开以后接收快捷键和复制粘贴，规则见 canvas-keys.ts */
export function useCanvasKeys(commands: CanvasCommands, enabled: boolean, { onAddNote, onPasteFiles, onPointerMode }: KeyOptions): void {
  useEffect(
    () => (enabled ? listenToCanvasKeys(commands, { onAddNote, onPasteFiles, onPointerMode }) : undefined),
    [commands, enabled, onAddNote, onPasteFiles, onPointerMode],
  );
}
