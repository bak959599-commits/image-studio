import { apiJson, postGeneration } from "@/components/client-api";
import { noteServerTime } from "@/components/server-clock";
import type { PublicTask } from "@/lib/types";
import { canvasFormat } from "./document";
import { inTime } from "./in-time";
import { refusalText } from "./problem-text";

/** 画布用到的接口。读取和保存不用 apiJson：冲突时要用到返回里的 current，而且每个请求都要有超时 */

export interface ServerCanvas {
  /** 这张画布属于谁，保存时原样带回；和当前登录的账号不一致时服务器拒绝 */
  ownerId: string;
  /** 只能比较是否相等；null 表示服务器上还没有画布 */
  version: string | null;
  format: number | null;
  updatedAt: string | null;
}

export interface LoadedCanvas extends ServerCanvas {
  snapshot: unknown;
}

export class CanvasRequestError extends Error {
  /** message 可以直接给用户看。status 为 null 表示没有收到答复：断网或超时，结果未知 */
  constructor(message: string, readonly status: number | null, readonly code: string | null = null) {
    super(message);
  }
}

const url = "/api/canvas-project";
const loadTimeoutMs = 30_000;
const saveTimeoutMs = 45_000;
/** 内容大的多等一会儿，按每秒至少传 20 KB 算，否则网络慢时每次都差一点超时，永远存不上 */
const slowestBytesPerMs = 20;

export const saveTimeoutFor = (bytes: number): number => saveTimeoutMs + Math.round(bytes / slowestBytesPerMs);

async function request(init: RequestInit, timeoutMs: number, signal?: AbortSignal): Promise<LoadedCanvas> {
  const sentAt = performance.now();
  const controller = new AbortController();
  const abort = (): void => controller.abort();
  const timer = setTimeout(abort, timeoutMs);
  signal?.addEventListener("abort", abort);
  let response: Response;
  let body: { project?: LoadedCanvas; error?: string; code?: string } | null;
  try {
    response = await fetch(url, { ...init, headers: { "Content-Type": "application/json" }, signal: controller.signal });
    body = await response.json().catch((caught: unknown) => {
      if (caught instanceof SyntaxError) {
        return null; // 网关的错误页
      }
      throw caught;
    });
  } catch {
    throw new CanvasRequestError("连不上服务器", null);
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
  }
  noteServerTime(response, sentAt);
  if (!response.ok || !body?.project) {
    const status = response.ok ? 502 : response.status;
    throw new CanvasRequestError(refusalText(status, body?.error), status, body?.code ?? null);
  }
  return body.project;
}

export function loadCanvas(signal?: AbortSignal): Promise<LoadedCanvas> {
  return request({}, loadTimeoutMs, signal);
}

export interface CanvasToSave {
  ownerId: string;
  baseVersion: string | null;
  /** 已经转成 JSON 的画布内容，不再重新转一遍 */
  content: string;
}

function saveBody({ baseVersion, content, ownerId }: CanvasToSave): string {
  return `{"ownerId":${JSON.stringify(ownerId)},"baseVersion":${JSON.stringify(baseVersion)},"format":${canvasFormat},"snapshot":${content}}`;
}

export function saveCanvas(canvas: CanvasToSave): Promise<ServerCanvas> {
  return request({ method: "PUT", body: saveBody(canvas) }, saveTimeoutFor(canvas.content.length));
}

/** 图片可以有几十 MB，按每秒至少传 50 KB 算 */
export const uploadTimeoutFor = (bytes: number): number => 60_000 + Math.round(bytes / 50);

export interface UploadedImage {
  imageId: string;
  url: string;
}

/** 上传和生成都带上画布属于谁：浏览器里换了账号而页面还不知道时，服务器会拒绝（412），不会存到、扣到别人账上 */
export function uploadImage(file: File, ownerId: string): Promise<UploadedImage> {
  const body = new FormData();
  body.append("image", file);
  body.append("ownerId", ownerId);
  return inTime(uploadTimeoutFor(file.size), (signal) => apiJson("/api/source-images", { method: "POST", body, signal }));
}

/** 超时由调用者管，见 session 的 submit */
export async function createTask(input: Record<string, unknown>, ownerId: string): Promise<PublicTask> {
  return (await postGeneration<{ taskId: string; task: PublicTask }>("/api/generation-tasks", { ...input, ownerId })).task;
}

const taskTimeoutMs = 20_000;

async function requestTask(path: string, init: RequestInit = {}): Promise<PublicTask> {
  return (await inTime(taskTimeoutMs, (signal) => apiJson<{ task: PublicTask }>(`/api/generation-tasks/${path}`, { ...init, signal }))).task;
}

export const fetchTask = (taskId: string): Promise<PublicTask> => requestTask(encodeURIComponent(taskId));
export const cancelTask = (taskId: string): Promise<PublicTask> => requestTask(`${encodeURIComponent(taskId)}/cancel`, { method: "POST" });

const keepaliveLimit = 60_000;

/** 关闭页面时的最后一次保存，不等结果。浏览器只允许很小的内容在页面关闭后继续发送 */
export function saveCanvasOnExit(canvas: CanvasToSave): boolean {
  const body = saveBody(canvas);
  if (new Blob([body]).size > keepaliveLimit) {
    return false;
  }
  void fetch(url, { method: "PUT", body, headers: { "Content-Type": "application/json" }, keepalive: true }).catch(() => undefined);
  return true;
}
