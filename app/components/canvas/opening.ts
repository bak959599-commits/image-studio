import { retryDelay } from "@/components/polling";
import { CanvasRequestError, loadCanvas } from "./canvas-api";
import { keepCanvas, keptCanvas } from "./kept-canvas";
import { openCanvas, startBlank } from "./session";
import type { OpenedCanvas, SessionServices } from "./session";

/** 外壳现在的情况 */
export interface Shell {
  /** 页面以为登录着的账号，可能已经过时：别的标签页换过账号时，刚读到的画布才是准的 */
  userId: string | undefined;
  refreshAccount: () => void;
}

export interface OpeningState {
  opened: OpenedCanvas | null;
  /** 还没读到时，服务器或网络的说明；一直在重试 */
  problem: string;
}

/** 打开画布：读取、重试、放弃打不开的内容重新开始。不依赖 React，单独能测 */
export class CanvasOpener {
  private state: OpeningState = { opened: null, problem: "" };
  private readonly listeners = new Set<() => void>();
  private loading: AbortController | null = null;

  constructor(private readonly services: SessionServices, private readonly shell: () => Shell) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get = (): OpeningState => this.state;

  private set(state: OpeningState): void {
    this.state = state;
    this.listeners.forEach((listener) => listener());
  }

  /** 进入画布页。返回离开时要调用的函数 */
  start = (): (() => void) => {
    const kept = keptCanvas();
    if (kept?.unfinished) {
      kept.checkAccount(this.shell().userId);
      this.set({ opened: { session: kept }, problem: "" });
    } else {
      this.reopen();
    }
    return () => this.loading?.abort();
  };

  /** 从服务器重新读，这里的内容不要了 */
  reopen = (): void => {
    this.loading?.abort();
    this.loading = new AbortController();
    keepCanvas(null);
    this.set({ opened: null, problem: "" });
    void this.load(this.loading.signal);
  };

  /** 放弃打不开或一打开就出错的内容，从空白开始。在用户改动之前不会盖掉原来的 */
  startOver = (): void => {
    if (this.state.opened) {
      this.show({ session: startBlank(this.state.opened, this.services) });
    }
  };

  private show(opened: OpenedCanvas): void {
    keepCanvas("session" in opened ? opened.session : null);
    this.set({ opened, problem: "" });
  }

  /** 没读到就一直重试。当成空画布打开的话，下一次自动保存会盖掉原来的内容 */
  private async load(signal: AbortSignal): Promise<void> {
    for (let failures = 1; !signal.aborted; failures += 1) {
      try {
        const loaded = await loadCanvas(signal); // 离开时会中断并抛错
        if (loaded.ownerId !== this.shell().userId) {
          this.shell().refreshAccount(); // 让页头显示的账号跟上
        }
        this.show(openCanvas(loaded, this.services));
        return;
      } catch (caught) {
        if (signal.aborted) {
          return;
        }
        if (caught instanceof CanvasRequestError && caught.status === 401) {
          this.shell().refreshAccount(); // 登录已失效时由外壳转到登录页
        }
        this.set({ opened: null, problem: `${caught instanceof CanvasRequestError ? caught.message : "画布没有读出来"}，正在重试…` });
        await new Promise((resolve) => setTimeout(resolve, retryDelay(failures)));
      }
    }
  }
}
