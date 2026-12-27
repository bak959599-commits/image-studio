// 渠道调用错误的分类：决定是否切换到下一个渠道。

export class ChannelError extends Error {
  /** true 表示问题在渠道本身，换一个渠道可能成功 */
  readonly retryable: boolean;

  constructor(message: string, retryable: boolean) {
    super(message);
    this.name = "ChannelError";
    this.retryable = retryable;
  }
}

const contentRejectionPattern =
  /content[_ -]?policy|content[_ -]?filter|moderation|safety[_ -]?(?:system|filter|violation|settings)|prohibited[_ -]?content|sensitive[_ -]?(?:content|word)|responsible ai|内容安全|内容审核|敏感内容|敏感词|违规/i;

/**
 * 只有渠道自身故障才切换：5xx、429、超时、鉴权 / 权限 / 欠费。
 * 请求参数错误和内容审核拒绝换渠道也不会成功，还可能重复计费；
 * 部分网关会用 403 / 5xx 包装审核拒绝，因此同时检查响应内容。
 */
export function isRetryableChannelResponse(status: number, body: string): boolean {
  if (contentRejectionPattern.test(body)) {
    return false;
  }
  return status >= 500 || [401, 402, 403, 408, 429].includes(status);
}
