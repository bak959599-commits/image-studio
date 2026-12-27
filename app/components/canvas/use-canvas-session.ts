"use client";

import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { cancelTask, fetchTask, loadCanvas, saveCanvas, uploadImage } from "./canvas-api";
import { emptySnapshot } from "./document";
import { guardLinks } from "./kept-canvas";
import { CanvasOpener } from "./opening";
import { CanvasSession } from "./session";
import type { OpenedCanvas, SessionServices } from "./session";

const services: SessionServices = { load: () => loadCanvas(), save: saveCanvas, fetchTask, cancelTask, uploadImage };

export interface OpeningCanvas {
  session: CanvasSession | null;
  problem: string;
  /** 读到了但打不开：旧版本的、比这个页面新的，或内容损坏 */
  unreadable: Extract<OpenedCanvas, { unreadable: string }>["unreadable"] | null;
  startOver: () => void;
  reopen: () => void;
}

/** 打开画布，规则见 opening.ts */
export function useCanvasSession(userId: string | undefined, refreshAccount: () => void): OpeningCanvas {
  const shell = useRef({ userId, refreshAccount });
  useEffect(() => {
    shell.current = { userId, refreshAccount };
  }, [refreshAccount, userId]);
  const [opener] = useState(() => new CanvasOpener(services, () => shell.current));
  useEffect(() => opener.start(), [opener]);
  const { opened, problem } = useSyncExternalStore(opener.subscribe, opener.get, opener.get);
  return useMemo(
    () => ({
      session: opened && "session" in opened ? opened.session : null,
      unreadable: opened && "unreadable" in opened ? opened.unreadable : null,
      problem, startOver: opener.startOver, reopen: opener.reopen,
    }),
    [opened, opener, problem],
  );
}

/** 有改动存不上时，点站内链接先问一下 */
export function useLeaveGuard(session: CanvasSession): void {
  useEffect(() => guardLinks(session), [session]);
}

/** 画布还没打开时，两侧面板照常显示用。不知道属于谁，所以不能提交和上传 */
export function createIdleSession(): CanvasSession {
  return new CanvasSession(emptySnapshot(), { ownerId: "", version: null }, services);
}
