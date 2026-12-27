import { noteServerTime, noteSubmitted } from "@/components/server-clock";

export class ApiError extends Error {
  readonly status: number;
  /** 服务端给出的错误代码，用来区分原因；没有时为 null */
  readonly code: string | null;
  /** 完整的响应内容，少数接口除了说明还有明细 */
  readonly body: unknown;

  constructor(message: string, status: number, code: string | null = null, body: unknown = null) {
    super(message);
    this.status = status;
    this.code = code;
    this.body = body;
  }
}

const isChinese = (text: string): boolean => /[\u4e00-\u9fff]/.test(text);

/**
 * 提交之后不知道做成了没有：断网，或 5xx（网站重启、超时时，前面的 Cloudflare 会返回 502、503、504 等）。服务器可能已经做完，只是答复没有传回来。
 * 做了就不能重来的操作不能说“失败，请再试”，要说清楚到哪里看结果。其他状态是服务器明确拒绝了。
 */
export const isUncertain = (caught: unknown): boolean => !(caught instanceof ApiError) || caught.status >= 500;

/** 有的说明自己带着“请重试。”，后面再接一句会重复 */
const withoutAdvice = (failure: string): string => failure.replace(/(?:，请(?:稍后)?(?:再试|重试))?。?$/, "");

/**
 * 显示给用户的错误说明，failure 是“什么没有做成”。服务端写的中文原样显示，里面写明了是哪一项、错在哪里；
 * 整段没有中文的是界面提交的格式有误；500 的内容可能是程序内部的错误，不显示。
 */
export function errorText(caught: unknown, failure: string): string {
  if (caught instanceof ApiError) {
    // 没有 JSON 内容的 5xx 是网站前面的代理返回的
    if (caught.status === 500 || (caught.status > 500 && caught.body === null)) {
      return `${withoutAdvice(failure)}，请稍后再试`;
    }
    return isChinese(caught.message) ? caught.message : "提交的内容不正确";
  }
  if (caught instanceof NoAnswer || caught instanceof TypeError) {
    return `${withoutAdvice(failure)}：网络连接不上，请检查网络后再试`;
  }
  // 界面自己写的说明是中文；程序和浏览器的原始报错是英文，不显示
  return caught instanceof Error && isChinese(caught.message) ? caught.message : failure;
}

/** 断网或答复不完整。浏览器的原始报错是英文（Failed to fetch），有的页面会直接显示 message，因此在这里就换成中文 */
class NoAnswer extends Error {}

async function send(url: string, init?: RequestInit): Promise<Response> {
  const response = await fetch(url, init).catch(() => {
    throw new NoAnswer("没有收到服务器的答复，请检查网络");
  });
  if (response.ok) {
    return response;
  }
  const payload = (await response.json().catch(() => null)) as { error?: string; code?: string } | null;
  // 没有说明的多半是网站前面的代理返回的网页；400 又没有中文的，是提交的格式有误
  const text = !payload?.error ? `服务器没有正常答复（${response.status}），请稍后再试` : response.status === 400 && !isChinese(payload.error) ? "提交的内容不正确" : payload.error;
  throw new ApiError(text, response.status, payload?.code ?? null, payload);
}

export async function apiJson<T>(url: string, init?: RequestInit): Promise<T> {
  const sentAt = performance.now();
  const response = await send(url, {
    ...init,
    headers: {
      ...(init?.body instanceof FormData ? {} : { "Content-Type": "application/json" }),
      ...init?.headers,
    },
  });

  noteServerTime(response, sentAt);
  return response.json().catch(() => {
    throw new NoAnswer("服务器的答复不完整，请刷新后再看");
  }) as Promise<T>;
}

/** 接口返回的是文件而不是 JSON。失败时仍是普通的 JSON 错误 */
export function apiFile(url: string, body: unknown): Promise<Response> {
  return send(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
}

/** 提交生成任务。记下提交时刻，进行中的计时从这里起算。没有收到结果时任务可能已经建了，再点一次会再扣一次费 */
export async function postGeneration<T extends { taskId: string }>(url: string, body: unknown): Promise<T> {
  const sentAt = performance.now();
  const created = await apiJson<T>(url, { method: "POST", body: JSON.stringify(body) }).catch((caught: unknown) => {
    const isRefused = caught instanceof ApiError && caught.status !== 500 && caught.body !== null; // 服务器写明了原因，例如 503 没有可用的模型
    throw isRefused || !isUncertain(caught) ? caught : new Error("没有收到结果，可能已经提交。请先到会话里看有没有新的任务，没有再重新提交");
  });
  noteSubmitted(created.taskId, sentAt);
  return created;
}

export async function copyTextToClipboard(value: string): Promise<void> {
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return;
    } catch {
      // 一些手机应用内置的浏览器有这个接口但不允许写，改用下面的老办法再试一次
    }
  }

  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.setAttribute("readonly", "true");
  textarea.style.position = "fixed";
  textarea.style.left = "-9999px";
  textarea.style.top = "0";
  // 模态弹窗打开时，弹窗以外的内容不能选中
  const dialogs = document.querySelectorAll("dialog[open]");
  (dialogs[dialogs.length - 1] ?? document.body).append(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();

  if (!copied) {
    throw new Error("当前浏览器不允许自动复制，请手动复制。");
  }
}

export function formatDateTime(value: string): string {
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).format(new Date(value));
}

export const modeLabels = {
  text_to_image: "文生图",
  image_to_image: "图生图",
  edit_image: "图生图",
} as const;

export const statusLabels = {
  queued: "排队中",
  processing: "生成中",
  succeeded: "完成",
  failed: "失败",
} as const;

export const progressStageLabels = {
  queued: "排队中",
  requesting: "请求中",
  generating: "生成中",
  saving: "保存中",
  completed: "完成",
  failed: "失败",
  canceled: "已停止",
} as const;

export const categoryLabels = {
  use_case: "用途模板",
  platform: "平台模板",
  company: "公司模板",
} as const;
