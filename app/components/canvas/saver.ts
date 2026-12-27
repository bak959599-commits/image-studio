import { retryDelay } from "@/components/polling";
import type { CanvasToSave, LoadedCanvas, ServerCanvas } from "./canvas-api";
import { CanvasRequestError } from "./canvas-api";
import { canvasFormat } from "./document";

export type SaveStatus =
  | { state: "saved" | "pending" | "saving" }
  /** 没存上，过一会儿自动再试 */
  | { state: "retrying"; message: string }
  /** 登录过期。内容留在页面上，重新登录后接着存 */
  | { state: "signedOut" }
  /** 登录的账号已经换成别人。保留内容，不再自动保存；换回来以后可以接着存 */
  | { state: "otherAccount" }
  /** 服务器不接受，例如内容过大；再试也一样，等用户改过或点了重试再存 */
  | { state: "rejected"; message: string }
  /** 别处存过更新的内容。在用户选好之前不再保存 */
  | { state: "conflict"; current: ServerCanvas }
  /** 打开时有看不懂的内容。用户同意去掉之前不保存 */
  | { state: "held"; message: string }
  /** 这个页面太旧，或画布出错了：不再保存 */
  | { state: "stopped"; message: string };

interface SaverOptions {
  /** 要保存的内容，已经转成 JSON */
  read: () => string;
  /** 现在的内容和最近一次存上（或打开、载入）的是不是一样。视角不算，它本来就不触发保存 */
  unchanged?: () => boolean;
  load: () => Promise<LoadedCanvas>;
  save: (canvas: CanvasToSave) => Promise<ServerCanvas>;
  onStatus: (status: SaveStatus) => void;
  /** 最近一次 read 的内容存好了 */
  onSaved: () => void;
  onConflict: (latest: LoadedCanvas) => void;
  delayMs?: number;
  retryMs?: (failures: number) => number;
}

/** halted：正要发出时发现已经停下了，没有发 */
type Outcome = "saved" | "again" | "halted" | "signedOut" | "otherAccount" | { conflict: LoadedCanvas } | { retry: string } | { rejected: string } | { stopped: string };

const saveDelayMs = 900;
const keptAttempts = 3;
/** 登录过期后，隔多久问一次登录回来没有，最长一分钟。回到这个标签页或点了按钮会马上问 */
const maxSignedOutDelayMs = 60_000;

/**
 * 画布自动保存。停手一会儿才存；同时只有一个保存请求；每次都带着上一次的版本，由服务器核对。
 * 没收到答复时不知道存没存进去：先读一次，是自己存的就认下，版本没变就重发，都不是才算冲突。
 */
export class CanvasSaver {
  private dirty = false;
  private sending = false;
  // 下面几件事都会让保存停下，可以同时有，各自解除：解除了一件，另一件还在就仍然不能保存
  /** 登录的账号已经换成别人 */
  private foreign = false;
  /** 有看不懂的内容，等用户同意去掉 */
  private held: string | null = null;
  /** 别处存过，等用户选 */
  private conflict: ServerCanvas | null = null;
  /** 不再保存，而且不能恢复 */
  private ended = false;
  private failures = 0;
  /** 没存上过，之后还没有存好：正在重试的那几十秒里也算，见 session 的 stuck */
  private failed = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  /** 正在存的时候又要求马上存 */
  private urgent = false;
  /** 在当前版本上发出过、不知道结果的内容 */
  private unsure: string[] = [];
  /** 上次因为登录过期没存上：先问一下登录回来没有，不把整份内容白传一遍 */
  private askFirst = false;
  /** 服务器上就是最近一次存上的那份。发出过保存而还没有确认存上时是 false：那时内容改回去了也要存 */
  private known = true;
  private readonly delayMs: number;
  private readonly retryMs: (failures: number) => number;

  constructor(readonly ownerId: string, private version: string | null, private readonly options: SaverOptions) {
    this.delayMs = options.delayMs ?? saveDelayMs;
    this.retryMs = options.retryMs ?? retryDelay;
  }

  /** 内容改了：停手一会儿再存。上次没存上、正等着重试时不重新计时，否则一直编辑就一直不重试 */
  changed(): void {
    this.dirty = true;
    if (this.waitingFor) {
      this.reportIdle(); // 显示的状态不变，但从现在起关页面会丢内容，要让外面知道
    }
    if (this.waitingFor || this.ended || this.sending || (this.failures > 0 && this.timer !== undefined)) {
      return;
    }
    this.report({ state: "pending" });
    this.schedule(this.delayMs);
  }

  /** 不等了，有没存的就马上存。正在存时，存完接着存 */
  flush(): void {
    this.urgent = true;
    void this.send();
  }

  get unsaved(): boolean {
    return !this.ended && (this.dirty || this.sending);
  }

  /** 有没存的，而且不会在几秒内自己存好：停着等用户处理，或上次没存上 */
  get stuck(): boolean {
    return this.unsaved && (this.failed || this.waitingFor !== null);
  }

  /** 关闭页面时还没发出去的内容，交给调用者用能在关闭时发出的方式存。页面可能并没有真的关，所以记下来，之后不会和自己冲突 */
  leftover(): CanvasToSave | null {
    if (!this.dirty || this.sending || this.waitingFor || this.ended || this.unsure.length > 0) {
      return null;
    }
    const content = this.options.read();
    this.unsure = [content];
    this.known = false;
    return { ownerId: this.ownerId, baseVersion: this.version, content };
  }

  /** 服务器上的哪一版是现在内容的基础 */
  get baseVersion(): string | null {
    return this.version;
  }

  /** 画布已经换成服务器上的这一版 */
  reset(version: string | null): void {
    if (!this.ended) {
      this.dirty = false;
      this.failed = false;
      this.known = true;
      this.rebase(version);
      this.reportIdle();
    }
  }

  /** 用户看过冲突后决定：在刚读到的这一版上保存现在的内容。这期间别处又存过的话会再次冲突 */
  saveOver(version: string | null): void {
    if (!this.ended) {
      this.rebase(version);
      this.known = false; // 服务器上是别处的内容
      this.dirty = true;
      this.flush();
    }
  }

  /** 有看不懂的内容：先不保存，等用户同意 */
  hold(message: string): void {
    this.held = message;
    this.pause();
  }

  /** 用户同意去掉看不懂的内容 */
  accept(): void {
    this.held = null;
    this.resume();
  }

  /** 发现登录的账号已经换了：停止自动保存，内容留着 */
  block(): void {
    this.foreign = true;
    this.pause();
  }

  /** 换回了原来的账号 */
  unblock(): void {
    this.foreign = false;
    this.resume();
  }

  private pause(): void {
    if (!this.ended) {
      clearTimeout(this.timer);
      this.timer = undefined;
      this.reportIdle();
    }
  }

  private resume(): void {
    if (!this.ended) {
      this.reportIdle();
      this.flush();
    }
  }

  /** 不再保存。没有 message 时是安静地关掉 */
  stop(message?: string): void {
    this.ended = true;
    clearTimeout(this.timer);
    if (message !== undefined) {
      this.report({ state: "stopped", message });
    }
  }

  private rebase(version: string | null): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    this.version = version;
    this.unsure = [];
    this.conflict = null;
    this.failures = 0;
  }

  /** 保存停在哪件事上，没有就是 null。有几件时先说最要紧的 */
  private get waitingFor(): SaveStatus | null {
    if (this.ended) {
      return null;
    }
    if (this.foreign) {
      return { state: "otherAccount" };
    }
    if (this.held !== null) {
      return { state: "held", message: this.held };
    }
    return this.conflict && { state: "conflict", current: this.conflict };
  }

  /** 只要还停着，报告的就是停下来的原因：在途的保存这时才回来，也不能显示成“已保存”或“正在重试” */
  private report(status: SaveStatus): void {
    this.guard(() => this.options.onStatus(this.waitingFor ?? status));
  }

  private reportIdle(): void {
    this.report({ state: this.dirty ? "pending" : "saved" });
  }

  /** 界面那边出错不能影响保存 */
  private guard(run: () => void): void {
    try {
      run();
    } catch (caught) {
      console.error(caught);
    }
  }

  private schedule(delay: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.send(); // 停着、停用时不会真的发
    }, delay);
  }

  private async send(): Promise<void> {
    if (this.sending || this.waitingFor || this.ended) {
      return;
    }
    clearTimeout(this.timer);
    this.timer = undefined;
    this.urgent = false;
    if (!this.dirty) {
      return;
    }
    if (this.known && this.options.unchanged?.()) {
      this.dirty = false; // 改了又改回去，例如余额不足时收回了节点。再存一遍会换出新版本，让别的标签页白白冲突
      this.reportIdle();
      return;
    }
    this.known = false;
    this.sending = true;
    this.dirty = false;
    let outcome: Outcome;
    try {
      this.report({ state: "saving" });
      const content = this.options.read();
      outcome = await this.attempt(content);
      if (outcome === "again") {
        outcome = await this.attempt(content);
      }
    } catch (caught) {
      console.error(caught);
      outcome = { rejected: "保存时出错了" };
    } finally {
      this.sending = false;
    }
    if (!this.ended) {
      this.settle(outcome);
    }
  }

  private settle(outcome: Outcome): void {
    if (outcome === "saved") {
      this.failures = 0;
      this.failed = false;
      this.known = true;
      this.unsure = [];
      this.guard(this.options.onSaved);
      this.reportIdle();
      if (this.dirty) {
        this.schedule(this.urgent ? 0 : this.delayMs);
      }
      return;
    }
    this.dirty = true;
    if (outcome === "halted") {
      this.reportIdle();
      return;
    }
    this.failed = true;
    if (outcome === "otherAccount") {
      this.block();
    } else if (outcome === "signedOut") {
      this.failures += 1;
      this.askFirst = true;
      this.report({ state: "signedOut" });
      this.schedule(Math.min(maxSignedOutDelayMs, this.retryMs(1) * 2 ** Math.min(this.failures - 1, 10)));
    } else if (outcome === "again" || "retry" in outcome) {
      this.failures += 1;
      this.report({ state: "retrying", message: outcome === "again" ? "画布正在别处保存" : outcome.retry });
      this.schedule(this.retryMs(this.failures));
    } else if ("conflict" in outcome) {
      const { conflict } = outcome;
      this.conflict = conflict;
      this.reportIdle();
      this.guard(() => this.options.onConflict(conflict));
    } else if ("rejected" in outcome) {
      this.failures = 0;
      this.report({ state: "rejected", message: outcome.rejected });
    } else {
      this.stop(outcome.stopped);
    }
  }

  private async attempt(content: string): Promise<Outcome> {
    if (this.unsure.length > 0 || this.askFirst) {
      const settled = await this.settleUnsure(content);
      if (settled) {
        return settled;
      }
      if (this.ended || this.waitingFor) {
        return "halted"; // 问服务器的这段时间里画布出错了，或停下来等用户了
      }
    }
    try {
      this.version = (await this.options.save({ ownerId: this.ownerId, baseVersion: this.version, content })).version;
      return "saved";
    } catch (caught) {
      const { message, status } = caught instanceof CanvasRequestError ? caught : new CanvasRequestError("连不上服务器", null);
      if (status === 409) {
        return (await this.settleUnsure(content)) ?? "again";
      }
      if (status === 428) {
        return { stopped: message };
      }
      if (status === null || status >= 500) {
        this.unsure = [...this.unsure, content].slice(-keptAttempts);
      }
      return this.problem(message, status);
    }
  }

  private problem(message: string, status: number | null): Outcome {
    if (status === 401) {
      return "signedOut";
    }
    if (status === 412) {
      return "otherAccount";
    }
    return status === null || status >= 500 || status === 408 || status === 429 ? { retry: message } : { rejected: message };
  }

  /**
   * 读一次服务器上的内容，弄清之前发出的到底存进去没有。
   * 返回 null 表示版本没变，可以在原来的版本上保存。
   */
  private async settleUnsure(content: string): Promise<Outcome | null> {
    let server: LoadedCanvas;
    try {
      server = await this.options.load();
    } catch (caught) {
      return caught instanceof CanvasRequestError ? this.problem(caught.message, caught.status) : { retry: "连不上服务器" };
    }
    this.askFirst = false;
    if (server.ownerId !== this.ownerId) {
      return "otherAccount"; // 读到的是别人的画布，不能拿来比较，更不能载入
    }
    if (server.version === this.version) {
      return null;
    }
    const stored = server.format === canvasFormat ? JSON.stringify(server.snapshot) : null;
    if (stored === null || ![...this.unsure, content].includes(stored)) {
      return { conflict: server };
    }
    // 就是自己存的，只是当时没收到答复
    this.version = server.version;
    this.unsure = [];
    return stored === content ? "saved" : "again";
  }
}
