const hasChinese = (text: string): boolean => /[\u4e00-\u9fff]/.test(text);

/** 服务器答复了的状态码；没有收到答复（断网、超时）时为 null。ApiError 和 CanvasRequestError 都有 status */
export function answeredStatus(caught: unknown): number | null {
  return caught instanceof Error && "status" in caught && typeof caught.status === "number" ? caught.status : null;
}

/**
 * 服务器答复说没做成时，能给用户看的原因。4xx 里服务器写的中文照用；5xx 的内容可能是程序内部的报错，
 * 没有中文的多半是代理或格式检查的原文，都不显示。502、503、504 是网站前面的代理返回的，网站多半在重启。
 */
export function refusalText(status: number, text: string | undefined): string {
  if (status > 500) {
    return "网站暂时没有答复，可能正在重启";
  }
  if (status === 500) {
    return "服务器出错了";
  }
  return text && hasChinese(text) ? text : `服务器没有接受这次请求（${status}）`;
}

/** 给用户看的出错说明：什么没有做成，为什么，接下来怎么办。action 是“什么没有做成” */
export function problemText(caught: unknown, action: string): string {
  const status = answeredStatus(caught);
  if (status === null) {
    return `${action}：连不上服务器，请检查网络后再试。`;
  }
  const { message } = caught as Error;
  const isExplained = status < 500 && hasChinese(message);
  return isExplained ? `${action}：${message}` : `${action}：${refusalText(status, message)}，请稍后再试。`;
}
