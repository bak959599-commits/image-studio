import { ApiError } from "@/components/client-api";
import type { PublicTask } from "@/lib/types";
import { CanvasRequestError } from "./canvas-api";
import type { CanvasToSave, LoadedCanvas, ServerCanvas, UploadedImage } from "./canvas-api";
import { canTakeLatest, tasksLosingPlaces } from "./compare";
import { canvasFormat, createSubmissionId, emptySnapshot, isSubmissionId, maxCanvasPages, readSnapshot } from "./document";
import type { CanvasSnapshot, ReadSnapshot } from "./document";
import type { Box } from "./geometry";
import { inTime } from "./in-time";
import { answeredStatus, problemText, refusalText } from "./problem-text";
import {
  bindTask, cancelTask, changePage, copyOfPage, createRun, dropSubmission, failSubmission, failTask, finishTask, placedImages, removeEdge, removeNodes, removePage, waitingKeys, waitingPlaces,
  waitingTaskIds,
} from "./operations";
import type { Pages, Point, RunInput } from "./operations";
import { CanvasSaver } from "./saver";
import type { SaveStatus } from "./saver";
import { CanvasStore } from "./store";
import { TaskFollower, isEnded } from "./task-follower";

/** 一直显示到用户关掉的提示 */
export interface CanvasNotice {
  tone: "error" | "info";
  text: string;
  /** 提示里的“停止这个任务”：任务编号，或还没有答复的提交编号 */
  stopTaskId?: string;
}

export interface SessionState {
  save: SaveStatus;
  /** 正在进行的任务，新的在前 */
  tasks: PublicTask[];
  /** 暂时查不到任务状态，正在重试 */
  trouble: boolean;
  /** 查任务时发现登录过期了 */
  signedOut: boolean;
  notice: CanvasNotice | null;
  /** 过几秒自动收起的成功提示。和 notice 分开，不会顶掉还没看到的错误 */
  flash: string;
  /** 正在处理用户对冲突的选择 */
  resolving: boolean;
}

export interface SessionServices {
  load: () => Promise<LoadedCanvas>;
  save: (canvas: CanvasToSave) => Promise<ServerCanvas>;
  fetchTask: (taskId: string) => Promise<PublicTask>;
  cancelTask: (taskId: string) => Promise<PublicTask>;
  uploadImage: (file: File, ownerId: string) => Promise<UploadedImage>;
}

/** 当前页面上要跟着更新的内容。画布离开又打开后换成新页面的 */
export interface SessionView {
  /** 积分变了。登录过期时不能调用：外壳发现没有登录会跳走，没保存的内容就没了 */
  refreshAccount: () => void;
  /** 有新的图了 */
  refreshImages: () => void;
}

interface SessionTiming {
  saveDelayMs?: number;
  pollMs?: number;
  retryMs?: (failures: number) => number;
}

/** 服务器发现登录的账号不是这张画布的主人，什么都没有做 */
const isForeign = (caught: unknown): boolean => caught instanceof ApiError && caught.status === 412;
/** 余额不足，或换了账号：没有建任务也没有扣费，充值或换回来再点就是了，不在画布上留下失败的节点 */
export const isWithdrawn = (caught: unknown): boolean => isForeign(caught) || (caught instanceof ApiError && caught.status === 402);

/** 一次提交的进展。答复回来之前，画布上的节点都写着提交编号 */
type Submission = { state: "waiting"; stop: boolean } | { state: "bound"; taskId: string } | { state: "failed"; error: string; unsure: boolean };

/** 用户没有动过时应有的内容：从某次保存算起，加上之后任务自己带来的变化 */
interface Baseline {
  pages: Pages;
  /** 这期间有了结果的任务 */
  ended: Set<string>;
}

const lostSubmission = "离开画布时还没有收到提交结果，无法继续查询。如果已经生成，图片在历史记录里。";
const unansweredSubmission = "没有收到服务器的答复，任务可能已经提交并扣费。请先看历史记录，确认没有再重新生成。";
const removedWaiting = "任务还在继续，积分照常扣除；完成后的图片在历史素材里能找到。";
const copySuffix = "（这里的副本）";
/** 提交只传文字和图片编号，这么久还没有答复就当作结果不明 */
const submitTimeoutMs = 60_000;

export type OpenedCanvas =
  | { session: CanvasSession }
  /** old：旧 tldraw 页面存的；newer：更新的页面存的；damaged：读不出来 */
  | { unreadable: "old" | "newer" | "damaged"; ownerId: string; version: string | null };

/** 读服务器上的内容，格式不对或看不懂时返回 null。format 是 null 的是旧画布，不能按“较早的格式”转换（JS 里 null < 1 成立） */
function readCanvas(loaded: LoadedCanvas): ReadSnapshot | null {
  return loaded.format === canvasFormat ? readSnapshot(loaded.snapshot) : null;
}

/** 从服务器读到的内容怎么打开。打不开的不能当成空画布，否则下一次自动保存会盖掉它 */
export function openCanvas(loaded: LoadedCanvas, services: SessionServices, timing?: SessionTiming): OpenedCanvas {
  const { format, ownerId, version } = loaded;
  if (version === null) {
    return { session: new CanvasSession(emptySnapshot(), { ownerId, version }, services, timing) };
  }
  const read = readCanvas(loaded);
  if (!read) {
    return { unreadable: format === null ? "old" : format > canvasFormat ? "newer" : "damaged", ownerId, version };
  }
  const session = new CanvasSession(read.snapshot, { ownerId, version }, services, timing);
  session.holdIfSkipped(read);
  return { session };
}

/**
 * 放弃打不开或一打开就出错的内容，从空白开始。版本用打开时读到的那个，不能重新读：
 * 这期间别处可能已经放弃过并存了新内容，用旧版本保存会被当成冲突，由用户选，用新版本就无声盖掉了。
 */
export function startBlank(opened: OpenedCanvas, services: SessionServices, timing?: SessionTiming): CanvasSession {
  const { ownerId, version } = "session" in opened ? opened.session : opened;
  return new CanvasSession(emptySnapshot(), { ownerId, version }, services, timing);
}

/** 一张打开的画布：内容、保存和任务跟踪。放在组件外面，离开页面后没存完的、没答复的提交还能继续 */
export class CanvasSession {
  readonly store: CanvasStore;
  private state: SessionState = { save: { state: "saved" }, tasks: [], trouble: false, signedOut: false, notice: null, flash: "", resolving: false };
  private readonly listeners = new Set<() => void>();
  private readonly submissions = new Map<string, Submission>();
  private readonly saver: CanvasSaver;
  private readonly follower: TaskFollower;
  private untouched: Baseline;
  /** 正在保存的那份，同样跟着任务变化；存好以后成为新的 untouched */
  private saving: Baseline;
  /** 服务器上的内容，和正在保存的内容。不跟着任务变，用来看有没有必要存 */
  private savedPages: Pages;
  private sentPages: Pages;
  /** 已经处理过的内容，用来分辨内容变了还是只换了选中 */
  private seenPages: Pages;
  /** 本页发起的任务 */
  private readonly ownTaskIds = new Set<string>();
  private attached = false;
  private working = 0;
  /** 画布出错或已经换成另一份：不再保存，也不再查任务 */
  private closed = false;
  private view: SessionView = { refreshAccount: () => undefined, refreshImages: () => undefined };

  constructor(snapshot: CanvasSnapshot, server: Pick<ServerCanvas, "ownerId" | "version">, private readonly services: SessionServices, timing: SessionTiming = {}) {
    const pages = this.resolveSubmissions(snapshot.pages);
    this.store = new CanvasStore({ ...snapshot, pages });
    this.untouched = { pages, ended: new Set() };
    this.saving = this.untouched;
    this.savedPages = snapshot.pages;
    this.sentPages = snapshot.pages;
    this.seenPages = pages;
    this.saver = new CanvasSaver(server.ownerId, server.version, {
      read: () => {
        this.sentPages = this.store.get().pages;
        this.saving = { pages: this.sentPages, ended: new Set() };
        return JSON.stringify(this.store.snapshot());
      },
      unchanged: () => JSON.stringify(this.store.get().pages) === JSON.stringify(this.savedPages),
      load: services.load,
      save: services.save,
      onStatus: (save) => this.set({ save }),
      onSaved: () => {
        this.untouched = this.saving;
        this.savedPages = this.sentPages;
      },
      onConflict: (latest) => this.handleConflict(latest),
      delayMs: timing.saveDelayMs,
      retryMs: timing.retryMs,
    });
    this.follower = new TaskFollower({
      fetchTask: services.fetchTask,
      onTask: (task) => this.receive(task),
      isGone: () => this.isStillOwner(),
      onGone: (taskId, message) => this.endMissing(taskId, message),
      onTrouble: (trouble) => {
        if (trouble !== this.state.trouble || (!trouble && this.state.signedOut)) {
          this.set({ trouble, signedOut: trouble && this.state.signedOut });
        }
      },
      onSignedOut: () => this.set({ signedOut: true }),
      intervalMs: timing.pollMs,
      retryMs: timing.retryMs,
    });
    this.store.subscribe(() => this.handleContent());
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get = (): SessionState => this.state;

  private set(change: Partial<SessionState>): void {
    this.state = { ...this.state, ...change };
    this.listeners.forEach((listener) => listener());
  }

  notify(notice: CanvasNotice | null): void {
    this.set({ notice });
  }

  /** 成功提示，过几秒自动收起 */
  say(flash: string): void {
    this.set({ flash });
  }

  // ---------- 打开和离开 ----------

  /** 画布显示出来了：接着查还没有结果的任务 */
  attach(view: SessionView): void {
    if (!this.closed) {
      this.view = view;
      this.attached = true;
      this.followWaiting();
    }
  }

  /** 离开画布：不再查任务，没存的马上存 */
  detach(): void {
    this.attached = false;
    this.follower.stop();
    this.saver.flush();
  }

  /** 还有没存完的内容，或提交还没答复：回来时要接着用这一份，不能重新读 */
  get unfinished(): boolean {
    return !this.closed && (this.saver.unsaved || this.submitting || this.working > 0);
  }

  /** 有没有关掉页面就会丢的改动 */
  get unsaved(): boolean {
    return this.saver.unsaved;
  }

  /** 有改动存不上：停着等用户处理，或上次没存上。平常几秒内就会存好的不算 */
  get stuck(): boolean {
    return this.saver.stuck;
  }

  /** 关闭页面时还没发出去的内容 */
  leftover(): CanvasToSave | null {
    return this.closed ? null : this.saver.leftover();
  }

  /** 画布显示出错：不保存这时的内容，而且不能再恢复 */
  crash(): void {
    this.end("画布出错，已停止保存");
  }

  /** 这一份不再用了（重新读取、换了账号） */
  close(): void {
    this.end();
  }

  private end(message?: string): void {
    this.closed = true;
    this.attached = false;
    this.follower.stop();
    this.saver.stop(message);
  }

  /** 用户点了重试，或标签页重新可见：马上接着存、接着查任务，不等下一次自动重试 */
  retrySave(): void {
    if (this.state.save.state === "otherAccount") {
      // 先问服务器换回来没有。还没问清就解除的话，这段时间里点生成会扣到别人账上
      this.isStillOwner().then((back) => (back ? this.resume() : undefined), () => undefined);
    } else {
      this.saver.flush();
      this.follower.hurry();
    }
  }

  // ---------- 账号 ----------

  /** 这张画布属于谁 */
  get ownerId(): string {
    return this.saver.ownerId;
  }

  /** 服务器上的哪一版是现在内容的基础 */
  get version(): string | null {
    return this.saver.baseVersion;
  }

  /** 页面知道了现在登录的是谁。没登录时是 undefined，等重新登录 */
  checkAccount(userId: string | undefined): void {
    if (userId === undefined || !this.saver.ownerId) {
      return;
    }
    if (userId !== this.saver.ownerId) {
      this.lockOut();
    } else if (this.state.save.state === "otherAccount") {
      this.resume();
    }
  }

  /** 确实换回了原来的账号：接着存、接着查 */
  private resume(): void {
    this.saver.unblock();
    this.followWaiting();
  }

  /** 这个浏览器已经换成别的账号登录：内容留着，不保存，也不用别人的身份去查任务 */
  private lockOut(): void {
    this.follower.stop();
    this.saver.block();
  }

  /** 问服务器现在登录的还是不是这张画布的主人，不是就停下来。问不到时抛错 */
  private async isStillOwner(): Promise<boolean> {
    const { ownerId } = await this.services.load();
    if (ownerId === this.saver.ownerId) {
      return true;
    }
    this.lockOut();
    return false;
  }

  /** 有看不懂的内容时先不保存：一保存它们就没了 */
  holdIfSkipped({ skipped }: ReadSnapshot): void {
    const parts = [skipped.pages > 0 ? `${skipped.pages} 页` : "", skipped.nodes > 0 ? `${skipped.nodes} 个节点` : ""].filter(Boolean);
    if (parts.length > 0) {
      const text = `画布里有 ${parts.join("、")}看不懂，没有显示出来`;
      this.saver.hold(text);
      this.notify({ tone: "error", text: `${text}。` });
    }
  }

  /** 同意去掉看不懂的内容，从现在起照常保存 */
  acceptSkipped(): void {
    this.notify(null);
    this.saver.accept();
  }

  private handleContent(): void {
    if (this.store.get().pages === this.seenPages) {
      return;
    }
    // 粘贴、重做可能带回早先的提交编号，换成后来的结果
    const resolved = this.resolveSubmissions(this.store.get().pages);
    this.seenPages = resolved;
    if (resolved !== this.store.get().pages) {
      this.store.settle((pages) => this.resolveSubmissions(pages));
      this.seenPages = this.store.get().pages;
    }
    this.saver.changed();
    this.followWaiting();
  }

  private followWaiting(): void {
    if (this.attached && this.state.save.state !== "otherAccount") {
      this.follower.follow([...waitingTaskIds(this.store.get().pages), ...this.state.tasks.map((task) => task.id)]);
    }
  }

  /** 任务带来的变化：不能撤销，也不算用户改过。retract 表示收回刚放上去的内容 */
  private settle(change: (pages: Pages) => Pages, endedTaskId?: string, retract = false): void {
    const baselines = new Set([this.untouched, this.saving]);
    for (const baseline of baselines) {
      baseline.pages = change(baseline.pages);
      if (endedTaskId) {
        baseline.ended.add(endedTaskId);
      }
    }
    if (retract) {
      this.store.retract(change);
    } else {
      this.store.settle(change);
    }
  }

  // ---------- 提交 ----------

  /** 上传一张图。登录的账号已经换了时服务器不收 */
  async upload(file: File): Promise<UploadedImage> {
    if (this.refusal) {
      throw new ApiError(this.refusal, 409);
    }
    try {
      return await this.services.uploadImage(file, this.ownerId);
    } catch (caught) {
      if (isForeign(caught)) {
        this.lockOut();
      }
      throw caught;
    }
  }

  /** 还没做完的事（例如正在上传的图）。做完之前离开再回来，仍然用这一份画布，做完的结果才有地方放 */
  async track<T>(work: Promise<T>): Promise<T> {
    this.working += 1;
    try {
      return await work;
    } finally {
      this.working -= 1;
    }
  }

  private get submitting(): boolean {
    return [...this.submissions.values()].some((item) => item.state === "waiting");
  }

  /** 画布上写着提交编号的节点：已经有答复的换成结果；不是这个页面正在提交的，没法知道是哪个任务，如实标成失败 */
  private resolveSubmissions(pages: Pages): Pages {
    return waitingKeys(pages).reduce((current, key) => {
      const submission = this.submissions.get(key);
      if ((key !== "" && !isSubmissionId(key)) || submission?.state === "waiting") {
        return current;
      }
      return submission?.state === "bound"
        ? bindTask(current, key, submission.taskId)
        : failSubmission(current, key, submission?.error ?? lostSubmission, submission?.unsure ?? true);
    }, pages);
  }

  /** 现在为什么不能生成和上传；能的时候是 null。还不知道画布是谁的、结果没有地方放或没法保存、会记到别人账上时都不行 */
  get refusal(): string | null {
    if (!this.ownerId) {
      return "画布还没有准备好，请稍候再试。";
    }
    const { state } = this.state.save;
    if (state === "otherAccount") {
      return "当前登录的账号已经换了，现在不能生成和上传，否则会扣到、存到那个账号上。请先登录回原来的账号，再回到这里。";
    }
    return this.closed || state === "stopped" ? "画布已经停止保存，现在生成或上传的图没有地方放。请先重新打开画布。" : null;
  }

  /**
   * 在画布上放好任务节点，再提交。提交失败时节点标成失败（或收回，见 isWithdrawn），并把错误抛给调用者显示。
   * send 必须把 ownerId 带给服务器，由它核对会不会扣到别人账上
   */
  async submit(input: Omit<RunInput, "submissionId" | "status">, center: Point, send: (ownerId: string) => Promise<PublicTask>, onPlaced: (box: Box) => void): Promise<void> {
    if (this.refusal) {
      throw new Error(this.refusal);
    }
    const submissionId = createSubmissionId();
    const submission: Submission = { state: "waiting", stop: false };
    this.submissions.set(submissionId, submission);
    const pageId = this.store.page().id;
    const run = createRun(this.store.page(), { ...input, submissionId }, center);
    this.store.edit((pages) => changePage(pages, pageId, () => run.page)); // 选中不变：原来选作参考的图仍然是参考
    try {
      onPlaced(run.box);
    } catch (caught) {
      console.error(caught); // 只是视角没有移过去
    }
    // 外壳查到没有登录就会跳走，没保存的内容就没了：只在确定还登录着时让它更新余额
    let signedIn = false;
    try {
      const task = await inTime(submitTimeoutMs, () => send(this.ownerId));
      signedIn = true;
      if (task.userId && task.userId !== this.saver.ownerId) {
        this.lockOut();
        throw new ApiError("当前登录的账号已经换了，这次生成记在了现在登录的账号上，结果在它的历史记录里。", 409); // 已经扣了费，节点要留下说明
      }
      this.submissions.set(submissionId, { state: "bound", taskId: task.id });
      this.ownTaskIds.add(task.id);
      const { notice, tasks } = this.state;
      this.set({ tasks: [task, ...tasks], notice: notice?.stopTaskId === submissionId ? { ...notice, stopTaskId: task.id } : notice });
      this.settle((pages) => bindTask(pages, submissionId, task.id));
      if (submission.stop) {
        void this.stopTask(task.id);
      }
    } catch (caught) {
      // 断网、超时、网关错误时没有答复：任务可能已经建好并扣费，不能说成没有提交
      const unsure = !(caught instanceof ApiError && caught.status < 500);
      signedIn = !unsure && caught.status !== 401;
      const error = unsure ? unansweredSubmission : refusalText(caught.status, caught.message);
      this.submissions.set(submissionId, { state: "failed", error, unsure });
      if (isWithdrawn(caught)) {
        this.settle((pages) => dropSubmission(pages, submissionId), undefined, true);
      } else {
        this.settle((pages) => failSubmission(pages, submissionId, error, unsure));
      }
      if (isForeign(caught)) {
        this.lockOut();
      }
      if (submission.stop || this.state.notice?.stopTaskId === submissionId) {
        // 前面的提示还在说“收到后马上停止”或“任务还在继续”
        this.notify({ tone: "error", text: unsure ? "没有收到提交的答复，没法停止。任务可能已经提交并扣费，请到历史记录里查看。" : `这次没有提交成功，不用停止了：${error}` });
      }
      throw unsure ? new Error(error) : error === caught.message ? caught : new ApiError(error, caught.status); // 按钮旁边会直接显示 message
    } finally {
      if (signedIn) {
        this.view.refreshAccount();
      }
      this.followWaiting();
      this.saver.flush(); // 任务编号马上存下来，离开再回来才接得上
    }
  }

  // ---------- 任务 ----------

  private receive(task: PublicTask, stopped = false): void {
    if (!isEnded(task)) {
      const known = this.state.tasks.some((item) => item.id === task.id);
      this.set({ tasks: known ? this.state.tasks.map((item) => (item.id === task.id ? task : item)) : [task, ...this.state.tasks] });
      return;
    }
    if (task.status === "succeeded") {
      this.dropTask(task.id);
      this.finish(task, stopped);
    } else if (task.progressStage === "canceled") {
      this.dropTask(task.id);
      this.settle((pages) => cancelTask(pages, task.id, task.errorMessage || "用户已停止生成"), task.id);
      this.say(task.errorMessage || "已停止生成");
    } else {
      this.endMissing(task.id, task.errorMessage || "生成失败");
    }
    this.view.refreshAccount();
  }

  private finish(task: PublicTask, stopped: boolean): void {
    const images = task.images ?? [];
    this.settle((pages) => finishTask(pages, { id: task.id, images, errorMessage: task.errorMessage }), task.id);
    this.view.refreshImages();
    const placed = placedImages(this.store.get().pages, task.id);
    const elsewhere = placed === 0 ? "画布上的位置已经删掉，图片在左侧“历史素材”里。" : `画布上放了 ${placed} 张，其余的在左侧“历史素材”里。`;
    if (images.length === 0) {
      this.notify({ tone: "error", text: "任务已完成，但图片已从历史记录里删除。" });
    } else if (task.errorMessage) {
      this.notify({ tone: "error", text: placed < images.length ? `${task.errorMessage}${elsewhere}` : task.errorMessage }); // 只生成了一部分
    } else if (placed < images.length) {
      this.notify({ tone: "info", text: `生成完成，共 ${images.length} 张。${elsewhere}` });
    } else {
      this.say(stopped ? "任务在停止前已经完成，图片已放入画布。" : `生成完成，共 ${images.length} 张，已放入画布。`);
    }
  }

  private endMissing(taskId: string, message: string): void {
    this.dropTask(taskId);
    this.settle((pages) => failTask(pages, taskId, message), taskId);
    this.notify({ tone: "error", text: message });
  }

  private dropTask(taskId: string): void {
    this.follower.forget(taskId);
    const { notice, tasks } = this.state;
    this.set({ tasks: tasks.filter((task) => task.id !== taskId), notice: notice?.stopTaskId === taskId ? null : notice });
  }

  /** taskId 也可以是还没有答复的提交编号：等答复回来再停 */
  async stopTask(taskId: string): Promise<void> {
    const submission = this.submissions.get(taskId);
    if (submission?.state === "waiting") {
      submission.stop = true;
      this.notify({ tone: "info", text: "还在等提交的答复，收到后马上停止。" });
      return;
    }
    if (submission) {
      return submission.state === "bound" ? this.stopTask(submission.taskId) : undefined;
    }
    let task: PublicTask;
    try {
      task = await this.services.cancelTask(taskId);
    } catch (caught) {
      this.notify({ tone: "error", text: answeredStatus(caught) === null ? "没有收到停止的答复，任务可能还在继续。请检查网络，再点一次停止。" : problemText(caught, "没有停止") });
      return;
    }
    // 停止请求在路上时，查询可能已经拿到结果并放好；任务也可能在停止前已经结束，按实际状态处理
    if (!this.closed && (this.state.tasks.some((item) => item.id === taskId) || waitingTaskIds(this.store.get().pages).includes(taskId))) {
      this.receive(task, true);
    }
  }

  /** 可能会去掉节点的操作。去掉的里面有还在等图的位置时，说明任务并没有停，并返回 true */
  private take(run: () => void, text: string): boolean {
    const before = waitingPlaces(this.store.get().pages);
    run();
    const after = waitingPlaces(this.store.get().pages);
    const affected = [...before].filter(([key, count]) => (after.get(key) ?? 0) < count).map(([key]) => key);
    if (affected.length > 0) {
      this.notify(affected.length === 1 ? { tone: "info", text, stopTaskId: affected[0] } : { tone: "info", text: `${text}不想要的话，在“画布任务”里逐个停止。` });
    }
    return affected.length > 0;
  }

  /** 删掉节点，和选中的那条线。一次撤销全部回来 */
  remove(ids: Iterable<string>, edgeId: string | null = null): boolean {
    const chosen = [...ids];
    return this.take(() => this.removeFromPage(chosen, edgeId), `只是从画布上删掉了位置，${removedWaiting}`);
  }

  /** 剪切：粘贴以后会接着等 */
  cut(ids: Iterable<string>): void {
    const chosen = [...ids];
    this.take(() => this.removeFromPage(chosen), `剪切了还在生成的内容，粘贴后会接着等图。${removedWaiting}`);
  }

  private removeFromPage(ids: string[], edgeId: string | null = null): void {
    this.store.edit((pages) => changePage(pages, this.store.page().id, (page) => removeNodes(edgeId ? removeEdge(page, edgeId) : page, ids)));
  }

  removePage(pageId: string): void {
    const name = this.store.get().pages.find((page) => page.id === pageId)?.name ?? "";
    if (!this.take(() => this.store.edit((pages) => removePage(pages, pageId)), `删掉的页里有还在生成的内容，${removedWaiting}`)) {
      this.say(`已删除“${name}”，可以撤销。`);
    }
  }

  undo(): void {
    this.take(() => this.store.undo(), `撤销只是从画布上去掉了这次生成，${removedWaiting}`);
  }

  redo(): void {
    this.take(() => this.store.redo(), `重做从画布上去掉了还在生成的内容，${removedWaiting}`);
  }

  // ---------- 冲突 ----------

  private handleConflict(latest: LoadedCanvas): void {
    const read = readCanvas(latest);
    if (!read || read.skipped.pages + read.skipped.nodes > 0 || this.submitting) {
      return; // 正在提交时换掉内容，答复回来就接不上了
    }
    if (canTakeLatest({ untouched: this.untouched.pages, local: this.store.get().pages, latest: read.snapshot.pages, needed: this.neededTaskIds })) {
      this.adopt(read, latest.version);
      this.say("画布已在别处更新，这里已换成最新内容。");
    }
  }

  /** 换成别处的内容时不能丢掉图的任务：上次保存后有了结果的，和本页发起的，包括还没有答复的提交 */
  private get neededTaskIds(): string[] {
    return [...this.untouched.ended, ...this.ownTaskIds, ...this.submissions.keys()]; // 有了答复的编号画布上已经没有了，不影响
  }

  private adopt(read: ReadSnapshot, version: string | null): void {
    const { snapshot } = read;
    const pages = this.resolveSubmissions(snapshot.pages);
    const { pageId } = this.store.get();
    this.untouched = { pages, ended: new Set() };
    this.saving = this.untouched;
    this.savedPages = snapshot.pages;
    this.seenPages = pages;
    this.saver.reset(version);
    this.store.replace({ ...snapshot, pages, pageId: pages.some((page) => page.id === pageId) ? pageId : snapshot.pageId });
    this.holdIfSkipped(read);
    this.followWaiting();
  }

  /**
   * 要和别处的内容一起留下的页：用户在这里改过的，和有图在别处没有位置的。其余的页用别处的就好。
   * 别处没有的页（自己新加的，或上一次没存成的副本）原样加进去，两边都有的才另存成副本。
   */
  private pagesToKeep(latest: Pages): Pages {
    const same = (page: Pages[number], others: Pages): boolean => JSON.stringify(page) === JSON.stringify(others.find((item) => item.id === page.id));
    const { pages } = this.store.get();
    const losing = tasksLosingPlaces(pages, latest, this.neededTaskIds);
    const hasLosing = (page: Pages[number]): boolean => page.nodes.some((node) => "taskId" in node && node.taskId !== null && losing.has(node.taskId));
    return pages
      .filter((page) => !same(page, latest) && (!same(page, this.untouched.pages) || hasLosing(page)))
      .map((page) => (latest.some((item) => item.id === page.id) ? copyOfPage(page, `${page.name}${copySuffix}`) : page));
  }

  /** 三种处理办法都先读一次最新的，再在那个版本上继续；这期间别处又存过，会再回到冲突 */
  async resolveConflict(choice: "latest" | "mine" | "both"): Promise<void> {
    if (this.state.save.state !== "conflict" || this.state.resolving) {
      return;
    }
    this.set({ resolving: true });
    try {
      const latest = await this.services.load();
      if (this.closed) {
        return;
      }
      if (latest.ownerId !== this.saver.ownerId) {
        this.saver.block(); // 读到的是另一个账号的画布，既不能载入也不能覆盖
        return;
      }
      if (latest.format !== null && latest.format > canvasFormat) {
        throw new Error("别处的画布是用更新的页面保存的，请刷新页面。");
      }
      if (choice === "mine") {
        this.saver.saveOver(latest.version);
        return;
      }
      const read = readCanvas(latest);
      if (!read) {
        throw new Error("别处的内容读不出来，只能用这里的内容覆盖。");
      }
      if (choice === "latest") {
        this.adopt(read, latest.version);
        return;
      }
      if (read.skipped.pages + read.skipped.nodes > 0) {
        throw new Error("别处的内容有一部分看不懂，合在一起会丢掉它们。请选其他办法。");
      }
      const { snapshot } = read;
      const copies = this.pagesToKeep(snapshot.pages);
      if (copies.length === 0) {
        this.adopt(read, latest.version); // 两边其实一样
        return;
      }
      if (snapshot.pages.length + copies.length > maxCanvasPages) {
        throw new Error(`两份都留会超过 ${maxCanvasPages} 页，请先在另一处删掉几页，或选其他办法。`);
      }
      this.adopt({ ...read, snapshot: { ...snapshot, pages: [...snapshot.pages, ...copies] } }, latest.version);
      this.untouched = { pages: snapshot.pages, ended: new Set() };
      this.store.openPage(copies[0].id);
      this.saver.saveOver(latest.version);
    } catch (caught) {
      const signedOut = caught instanceof CanvasRequestError && caught.status === 401;
      this.notify({ tone: "error", text: signedOut ? "登录已过期，请在新标签页登录后再选一次。" : caught instanceof CanvasRequestError ? `没有读到最新内容：${caught.message}。请再选一次。` : (caught as Error).message });
    } finally {
      this.set({ resolving: false });
    }
  }
}
