import { NextResponse } from "next/server";
import { ZodError } from "zod";

export function jsonError(message: string, status = 400, code?: string): NextResponse {
  return NextResponse.json({ error: message, ...(code ? { code } : {}) }, { status });
}

/** 现有接口的合法内容都远小于它；确实需要更大的接口自己指定 */
const defaultJsonBytes = 256 * 1024;

/**
 * 所有 JSON 接口都用它读取请求体，不要直接调用 request.json()：那样没有大小限制，一个几十 MB 的请求就能让整个网站停住。
 * 解析失败时不返回原始错误：它会带上请求内容的片段，其中可能有密钥。
 */
export async function readJson(
  request: Request,
  { emptyValue, maxBytes = defaultJsonBytes, tooLarge = "请求内容过大" }: { emptyValue?: unknown; maxBytes?: number; tooLarge?: string } = {},
): Promise<unknown> {
  const text = new TextDecoder().decode(await readBodyWithLimit(request, maxBytes, tooLarge));
  if (text === "" && emptyValue !== undefined) {
    return emptyValue;
  }
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw Object.assign(new Error("请求内容不是有效的 JSON"), { status: 400 });
  }
}

export class RequestTooLargeError extends Error {
  status = 413;
}

/** 边读边计数，超限立即中止；不依赖可以伪造或缺失的 Content-Length */
export async function readBodyWithLimit(request: Request, maxBytes: number, message: string): Promise<Uint8Array<ArrayBuffer>> {
  if (Number(request.headers.get("content-length") ?? 0) > maxBytes) {
    throw new RequestTooLargeError(message);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = request.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw new RequestTooLargeError(message);
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

/** 写进服务器日志的一行说明。SQLite 的错误 name 都是 Error，要靠 errcode 和 message 区分；message 里只有表名和列名 */
export function describeError(error: unknown): string {
  if (!(error instanceof Error)) {
    return "unknown error";
  }
  const { code, errcode } = error as Error & { code?: unknown; errcode?: unknown };
  return [error.name, code, errcode, error.message]
    .filter((part) => typeof part === "string" || typeof part === "number")
    .join(" ")
    .replace(/\p{C}+/gu, " ")
    .slice(0, 300);
}

export function handleRouteError(error: unknown): NextResponse {
  const response = errorResponse(error);
  if (response.status >= 500) {
    console.error("request failed:", describeError(error));
  }
  return response;
}

const defaultServerError = "服务器处理失败";

/** 没有写明 status 的错误，可能是数据库、文件系统或运行时抛出的英文原文，不能发给浏览器；程序里自己写的说明是中文，照常返回 */
const publicMessage = (message: string): string => (/[\u4e00-\u9fff]/.test(message) ? message : defaultServerError);

function errorResponse(error: unknown): NextResponse {
  if (error instanceof ZodError) {
    const message = error.issues.map((issue) => issue.message).join("; ");
    return jsonError(message || "请求参数不正确", 400);
  }

  if (error instanceof Error) {
    const code = "publicCode" in error && typeof error.publicCode === "string" ? error.publicCode : undefined;
    return "status" in error && typeof error.status === "number"
      ? jsonError(error.message, error.status, code)
      : jsonError(publicMessage(error.message), 500, code);
  }

  if (typeof error === "object" && error && "status" in error && "message" in error) {
    const message = typeof error.message === "string" ? error.message : defaultServerError;
    return typeof error.status === "number" ? jsonError(message, error.status) : jsonError(publicMessage(message), 500);
  }

  return jsonError(defaultServerError, 500);
}
