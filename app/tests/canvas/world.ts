/** 模拟环境：假时钟，加上按 /api/canvas-project 约定作答的服务器。走真实的 canvas-api.ts、saver.ts、session.ts，用默认的时间参数 */
import { afterEach, beforeEach, jest } from "bun:test";
import { ApiError } from "../../components/client-api";
import { cancelTask, fetchTask, loadCanvas, saveCanvas, uploadImage } from "../../components/canvas/canvas-api";
import type { CanvasSnapshot } from "../../components/canvas/document";
import { openCanvas } from "../../components/canvas/session";
import type { CanvasSession, SessionServices, SessionView } from "../../components/canvas/session";
import type { PublicTask } from "../../lib/types";

export const turn = async () => { for (let index = 0; index < 60; index += 1) await Promise.resolve(); };
/** 时钟往前走，每一小步都让等着的异步流程跑完 */
export async function advance(ms: number, step = 50): Promise<void> {
  for (let left = ms; left > 0; left -= step) {
    jest.advanceTimersByTime(Math.min(step, left));
    await turn();
  }
}

export interface Row { version: string | null; format: number | null; snapshot: unknown; updatedAt: string }
interface Call { method: string; url: string; body: Record<string, unknown> | null; at: number; status: number | "lost" | null }
type Hook = (call: Call) => Promise<"drop" | Response | void> | "drop" | Response | void;

export class FakeServer {
  rows = new Map<string, Row>();
  user: string | null = "u1";
  tasks = new Map<string, PublicTask>();
  calls: Call[] = [];
  now = 0;
  private versions = 0;
  /** 建了几个任务、存了几张上传的图 */
  created = 0;
  inFlightSaves = 0;
  mostSaves = 0;
  /** 请求到达之前：返回 drop 表示断网（没到服务器） */
  before: Hook = () => undefined;
  /** 已处理、答复回到浏览器之前：返回 drop 表示答复丢了 */
  after: Hook = () => undefined;

  row(user = "u1"): Row { return this.rows.get(user) ?? { version: null, format: null, snapshot: null, updatedAt: "2026-12-25T06:50:09.866Z" }; }
  put(snapshot: unknown, format: number | null = 1, user = "u1"): Row {
    this.versions += 1;
    const row = { version: `cver_${this.versions}`, format, snapshot: JSON.parse(JSON.stringify(snapshot)), updatedAt: "2026-12-25T06:50:09.902Z" };
    this.rows.set(user, row);
    return row;
  }
  saves(): Call[] { return this.calls.filter((call) => call.method === "PUT"); }
  polls(id?: string): Call[] { return this.calls.filter((call) => call.method === "GET" && call.url.startsWith("/api/generation-tasks/") && (!id || call.url.endsWith(id))); }

  private json(body: unknown, status = 200): Response { return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }); }

  private handle(call: Call): Response {
    if (this.user === null) return this.json({ error: "请先登录" }, 401);
    const ownerId = this.user;
    const project = (row: Row) => ({ id: row.version === null ? "canvas_empty" : "canvas_1", ownerId, name: "默认画布", ...row });
    if (call.url === "/api/canvas-project" && call.method === "GET") return this.json({ project: project(this.row(this.user)) });
    if (call.url === "/api/canvas-project") {
      const body = call.body ?? {};
      if ((body.snapshot ?? null) === null) return this.json({ error: "缺少画布内容" }, 400);
      if (body.ownerId === undefined || body.baseVersion === undefined || body.format === undefined) return this.json({ error: "画布已经升级，这次没有保存。请刷新页面后再编辑", code: "canvas_page_outdated" }, 428);
      if (JSON.stringify(body.snapshot).length > 5 * 1024 * 1024) return this.json({ error: "画布内容过大，请先删除不需要的素材后再保存" }, 413);
      if (body.ownerId !== this.user) return this.json({ error: "当前登录的账号已经换了，这次没有保存", code: "canvas_owner_changed" }, 412);
      const row = this.row(this.user);
      if (row.version !== body.baseVersion) {
        return this.json({ error: "画布已在别处更新，这次没有保存", code: "canvas_conflict", current: { version: row.version, format: row.format, updatedAt: row.version === null ? null : row.updatedAt } }, 409);
      }
      return this.json({ project: project(this.put(body.snapshot, body.format as number, this.user)) });
    }
    if (call.method === "POST" && (call.url === "/api/generation-tasks" || call.url === "/api/source-images")) {
      const [what, body] = [call.url.endsWith("tasks") ? "提交" : "上传", call.body ?? {}];
      if (body.ownerId !== undefined && (typeof body.ownerId !== "string" || !body.ownerId)) return this.json({ error: "ownerId 不能为空" }, 400);
      if (body.ownerId !== undefined && body.ownerId !== this.user) return this.json({ error: `当前登录的账号已经换了，这次没有${what}`, code: "owner_changed" }, 412);
      this.created += 1;
      if (what === "上传") return this.json({ imageId: `src_${this.created}`, url: `/api/files/src_${this.created}.png` });
      const task = { id: `task_new${this.created}`, status: "processing", progressStage: null, errorMessage: null, images: [], prompt: body.prompt, quantity: body.quantity ?? 1, userId: this.user } as unknown as PublicTask;
      this.tasks.set(task.id, task);
      return this.json({ taskId: task.id, task: { ...task } });
    }
    const [, id, action] = /^\/api\/generation-tasks\/([^/]+)(\/cancel)?$/.exec(call.url) ?? [];
    const task = id ? this.tasks.get(id) : undefined;
    if (!task) return this.json({ error: "任务不存在" }, 404);
    if (action && (task.status === "queued" || task.status === "processing")) {
      Object.assign(task, { status: "failed", progressStage: "canceled", errorMessage: "用户已停止生成" });
    }
    return this.json({ task });
  }

  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const call: Call = { method: init.method ?? "GET", url, body: init.body instanceof FormData ? Object.fromEntries(init.body.entries()) : init.body ? JSON.parse(init.body as string) : null, at: performance.now(), status: null };
    this.calls.push(call);
    const isSave = call.method === "PUT";
    if (isSave) { this.inFlightSaves += 1; this.mostSaves = Math.max(this.mostSaves, this.inFlightSaves); }
    const aborted = new Promise<never>((_, reject) => init.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    const work = async (): Promise<Response> => {
      const early = await this.before(call);
      if (early === "drop") throw new TypeError("Failed to fetch");
      const response = early instanceof Response ? early : this.handle(call);
      call.status = response.status;
      if ((await this.after(call)) === "drop") { call.status = "lost"; throw new TypeError("Failed to fetch"); }
      return response;
    };
    try {
      return await Promise.race([work(), aborted]);
    } finally {
      if (isSave) this.inFlightSaves -= 1;
    }
  };
}

export const hang = () => new Promise<never>(() => undefined);
export const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

export function services(extra: Partial<SessionServices> = {}): SessionServices {
  return {
    load: () => loadCanvas(),
    save: saveCanvas,
    fetchTask,
    cancelTask,
    uploadImage,
    ...extra,
  };
}

/** 像页面那样打开：读一次，再 openCanvas */
export async function openTab(extra: Partial<SessionServices & SessionView> = {}): Promise<CanvasSession> {
  const opened = openCanvas(await loadCanvas(), services(extra));
  if (!("session" in opened)) throw new Error(opened.unreadable);
  attachTo(opened.session, extra);
  await turn();
  return opened.session;
}
export function attachTo(session: CanvasSession, { refreshAccount = () => undefined, refreshImages = () => undefined }: Partial<SessionView> = {}): void {
  session.attach({ refreshAccount, refreshImages });
}

export function createWorld(): { server: FakeServer } {
  const world = { server: new FakeServer() };
  const realFetch = globalThis.fetch;
  beforeEach(() => {
    jest.useFakeTimers();
    world.server = new FakeServer();
    globalThis.fetch = ((url: string, init?: RequestInit) => world.server.fetch(url, init)) as typeof fetch;
  });
  afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    globalThis.fetch = realFetch;
  });
  return world;
}

export const kinds = (snapshot: Pick<CanvasSnapshot, "pages">) => snapshot.pages.flatMap((page) => page.nodes.map((node) => `${node.kind}${"status" in node ? `:${node.status}` : ""}`));
export { ApiError };
