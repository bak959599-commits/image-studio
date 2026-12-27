import type { ImageProvider, OpenAIOAuthAccountRow } from "./types";

export interface PromptOptimizationInput {
  prompt: string;
  mode: string;
  sizeLabel: string;
  templateName: string | null;
  templateDescription: string | null;
  variables: Record<string, string>;
}

interface ResponsesPayload {
  output_text?: string;
  output?: Array<{
    content?: Array<{
      text?: string;
      type?: string;
    }>;
  }>;
}

interface ChatCompletionsPayload {
  choices?: Array<{
    message?: {
      content?: string;
    };
  }>;
}

interface PromptOptimizerRuntimeSettings {
  provider: ImageProvider;
  baseUrl: string;
  bearerToken: string;
  model: string;
  openaiOAuthProxyUrl?: string | null;
  oauthAccountId?: string | null;
  chatGPTAccountId?: string | null;
}

const openAIChatGPTCodexResponsesUrl = "https://chatgpt.com/backend-api/codex/responses";
const openAICodexUserAgent = "codex_cli_rs/0.125.0";

const unusableReply = "提示词优化服务没有返回可用的内容，请再试一次；一直这样请联系管理员";
const noUsableChannel = "还没有可用的提示词优化渠道，请联系管理员配置";
const accountUnavailable = "提示词优化用的 OpenAI 账号暂时不能用，请联系管理员重新授权";

/** message 会显示给成员，不能带上游返回的内容：里面可能有账号信息、请求编号、密钥片段。那些放在 details 里，只写进服务器日志 */
class PromptOptimizerError extends Error {
  /** 返回给浏览器的状态码，不照搬上游的：上游的 401、429 在本站是别的意思。不用 502：Cloudflare 可能换成自己的错误页 */
  readonly status = 424;
  readonly details: string[];
  /** 上游答复的状态码，没有得到答复时为 null */
  readonly upstreamStatus: number | null;

  constructor(message: string, detail: string, upstreamStatus: number | null = null) {
    super(message);
    this.details = [detail];
    this.upstreamStatus = upstreamStatus;
  }
}

function explainUpstreamStatus(status: number): string {
  if (status === 429) {
    return "提示词优化服务限制了使用次数，请过几分钟再试；一直这样请联系管理员";
  }
  if ([401, 402, 403].includes(status)) {
    return "提示词优化服务拒绝了请求，请联系管理员检查渠道配置";
  }
  if ([404, 405].includes(status)) {
    return "没有找到提示词优化用的模型或接口，请联系管理员检查渠道和模型名称";
  }
  if ([408, 504, 524].includes(status)) {
    return "提示词优化服务太久没有答复，请稍后再试";
  }
  if (status >= 500) {
    return "提示词优化服务暂时不可用，请稍后再试";
  }
  return "提示词优化服务没有接受这次请求，可以改短提示词再试；还是不行请联系管理员";
}

/** 没有得到答复：连不上、中途断开或超时 */
function noReplyError(endpoint: string, error: unknown): PromptOptimizerError {
  const { cause, message } = error instanceof Error ? error : new Error(String(error));
  const { code, message: reason } = (cause ?? {}) as { code?: unknown; message?: unknown };
  const detail = [endpoint, message, code, reason].filter((part) => typeof part === "string").join(" ");
  return new PromptOptimizerError(
    /timeout|timed out|ETIMEDOUT/i.test(detail) ? "提示词优化服务太久没有答复，请稍后再试" : "连不上提示词优化服务，请稍后再试；一直这样请联系管理员",
    detail,
  );
}

/** 写进日志或账号状态的上游内容：有的上游会把密钥原样写回来，要去掉；控制字符能伪造日志行，也去掉；再截断 */
function forRecord(text: string, secret: string): string {
  return (secret ? text.split(secret).join("[密钥]") : text).replace(/\p{C}+/gu, " ").slice(0, 500);
}

const promptOptimizerSystemPrompt = [
  "你是一名 AI 图片生成的生产提示词总监，提示词会用于不同厂商的图片模型。",
  "你的任务是把用户的中文图片生成 prompt 优化成可直接用于生产的最终 prompt。",
  "只输出 JSON：{\"prompt\":\"...\"}，不要解释，不要 Markdown。",
  "优化原则：",
  "1. 保留用户原意，不虚构品牌、产品、人物身份或具体文字。",
  "2. 把提示词整理为场景、主体、构图、安全区、材质光影、输出约束。",
  "3. 空变量不要写入最终 prompt，不要出现占位符、变量名或“可为空”。",
  "4. 电商图强调产品轮廓、材质、真实阴影和干净背景。",
  "5. 封面图强调标题安全区、主体不要贴边、适合平台信息流裁切。",
  "6. 海报图强调单一强主视觉、信息层级、色调统一，避免杂乱拼贴。",
  "7. 避免文字乱码、多余小字、低清晰度、廉价促销感、畸形结构。",
].join("\n");

export function buildPromptOptimizerUserPrompt(input: PromptOptimizationInput): string {
  const variables = Object.entries(input.variables)
    .filter(([, value]) => value.trim())
    .map(([key, value]) => `${key}: ${value.trim()}`)
    .join("\n");

  return [
    `生成模式：${input.mode}`,
    `目标规格：${input.sizeLabel}`,
    input.templateName ? `生产模板：${input.templateName}` : "",
    input.templateDescription ? `模板说明：${input.templateDescription}` : "",
    variables ? `已填写变量：\n${variables}` : "",
    "当前 prompt：",
    input.prompt,
  ].filter(Boolean).join("\n\n");
}

export function extractOptimizedPrompt(payload: unknown): string {
  const maybeJson = extractTextPayload(payload).trim();
  if (!maybeJson) {
    throw new PromptOptimizerError(unusableReply, `返回的内容里没有提示词：${JSON.stringify(payload)}`);
  }

  const fenced = maybeJson.match(/```(?:json)?\s*([\s\S]*?)```/i)?.[1]?.trim();
  const raw = fenced || maybeJson;
  try {
    const parsed = JSON.parse(raw) as { prompt?: unknown };
    if (typeof parsed.prompt === "string" && parsed.prompt.trim()) {
      return parsed.prompt.trim();
    }
  } catch {
    // Some compatible providers ignore the JSON-only instruction. Plain text is still useful.
  }

  return raw.trim();
}

function extractTextPayload(payload: unknown): string {
  const responsesPayload = payload as ResponsesPayload;
  if (typeof responsesPayload.output_text === "string") {
    return responsesPayload.output_text;
  }

  const responseText = responsesPayload.output
    ?.flatMap((item) => item.content ?? [])
    .map((content) => content.text)
    .filter((text): text is string => Boolean(text))
    .join("\n");
  if (responseText) {
    return responseText;
  }

  const chatPayload = payload as ChatCompletionsPayload;
  return chatPayload.choices?.[0]?.message?.content ?? "";
}

export async function optimizePromptWithModel(input: PromptOptimizationInput): Promise<string> {
  let secret = "";
  try {
    const settings = await resolvePromptOptimizerRuntimeSettings();
    secret = settings.bearerToken;
    return await requestOptimizedPrompt(settings, buildPromptOptimizerUserPrompt(input));
  } catch (error) {
    if (error instanceof PromptOptimizerError) {
      console.error("prompt optimizer failed:", error.details.map((detail) => forRecord(detail, secret)).join(" | "));
    }
    throw error;
  }
}

async function requestOptimizedPrompt(settings: PromptOptimizerRuntimeSettings, userPrompt: string): Promise<string> {
  if (settings.provider === "openai_oauth") {
    return requestOpenAIOAuthPromptOptimization(settings, userPrompt);
  }

  const responsesError = await requestResponsesApi(settings.baseUrl, settings.model, settings.bearerToken, userPrompt)
    .then((payload) => {
      throw new OptimizedPromptResult(extractOptimizedPrompt(payload));
    })
    .catch((error: unknown) => error);

  if (responsesError instanceof OptimizedPromptResult) {
    return responsesError.prompt;
  }

  const shouldFallbackToChat =
    responsesError instanceof PromptOptimizerError &&
    responsesError.upstreamStatus !== null &&
    [400, 404, 405].includes(responsesError.upstreamStatus);

  if (!shouldFallbackToChat && responsesError instanceof Error) {
    throw responsesError;
  }

  try {
    return extractOptimizedPrompt(await requestChatCompletionsApi(settings.baseUrl, settings.model, settings.bearerToken, userPrompt));
  } catch (error) {
    if (error instanceof PromptOptimizerError && responsesError instanceof PromptOptimizerError) {
      error.details.unshift(...responsesError.details); // 两个接口都失败时，日志里都要有
    }
    throw error;
  }
}

async function resolvePromptOptimizerRuntimeSettings(): Promise<PromptOptimizerRuntimeSettings> {
  const [{ appConfig }, db] = await Promise.all([
    import("./config"),
    import("./db"),
  ]);
  const imageSettings = db.getRuntimeImageSettings();
  const promptSettings = db.getPromptOptimizerSettings();

  if (imageSettings.imageProvider === "openai_oauth") {
    const account = db.getUsableOpenAIOAuthAccount();
    if (!account) {
      throw new PromptOptimizerError(noUsableChannel, "已选择 OpenAI OAuth 模式，但后台没有可用 OpenAI 账号");
    }
    return {
      provider: "openai_oauth",
      baseUrl: appConfig.openaiOAuthApiBaseUrl.replace(/\/+$/, ""),
      bearerToken: await getFreshOpenAIAccessTokenForPrompt(account, imageSettings.openaiOAuthProxyUrl),
      model: promptSettings.model,
      openaiOAuthProxyUrl: imageSettings.openaiOAuthProxyUrl,
      oauthAccountId: account.id,
      chatGPTAccountId: account.account_id,
    };
  }

  if (!imageSettings.sub2apiApiKey) {
    throw new PromptOptimizerError(noUsableChannel, "未配置渠道");
  }

  return {
    provider: "sub2api",
    baseUrl: imageSettings.sub2apiBaseUrl.replace(/\/+$/, ""),
    bearerToken: imageSettings.sub2apiApiKey,
    model: promptSettings.model,
  };
}

async function getFreshOpenAIAccessTokenForPrompt(
  account: OpenAIOAuthAccountRow,
  proxyUrl?: string | null,
): Promise<string> {
  const [oauth, db] = await Promise.all([
    import("./openai-oauth"),
    import("./db"),
  ]);

  if (!oauth.shouldRefreshOpenAIToken(account.expires_at)) {
    try {
      return oauth.decryptToken(account.access_token_ciphertext);
    } catch (error) {
      throw new PromptOptimizerError(accountUnavailable, `OpenAI OAuth token 解密失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  let currentRefreshToken = "";
  try {
    currentRefreshToken = oauth.decryptToken(account.refresh_token_ciphertext);
    const refreshed = await oauth.refreshOpenAIOAuthToken({
      refreshToken: currentRefreshToken,
      clientId: account.client_id,
      proxyUrl,
    });
    const userInfo = oauth.decodeOpenAIIdToken(refreshed.id_token);
    const nextRefreshToken = refreshed.refresh_token || currentRefreshToken;
    db.updateOpenAIOAuthAccountTokens(account.id, {
      accessTokenCiphertext: oauth.encryptToken(refreshed.access_token),
      refreshTokenCiphertext: oauth.encryptToken(nextRefreshToken),
      expiresAt: oauth.tokenExpiresAt(refreshed.expires_in),
      email: userInfo.email,
      accountId: userInfo.accountId,
      userId: userInfo.userId,
      organizationId: userInfo.organizationId,
      planType: userInfo.planType,
    });
    return refreshed.access_token;
  } catch (error) {
    const message = forRecord(error instanceof Error ? error.message : "OpenAI OAuth token refresh failed", currentRefreshToken);
    db.updateOpenAIOAuthAccountStatus(account.id, "error", message);
    throw new PromptOptimizerError(accountUnavailable, `OpenAI OAuth token 刷新失败：${message}`);
  }
}

async function requestResponsesApi(baseUrl: string, model: string, apiKey: string, userPrompt: string): Promise<unknown> {
  return readOptimizerResponse("Responses", () => fetch(`${baseUrl}/responses`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      input: [
        { role: "system", content: [{ type: "input_text", text: promptOptimizerSystemPrompt }] },
        { role: "user", content: [{ type: "input_text", text: userPrompt }] },
      ],
    }),
  }));
}

async function requestChatCompletionsApi(baseUrl: string, model: string, apiKey: string, userPrompt: string): Promise<unknown> {
  return readOptimizerResponse("Chat Completions", () => fetch(`${baseUrl}/chat/completions`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model,
      messages: [
        { role: "system", content: promptOptimizerSystemPrompt },
        { role: "user", content: userPrompt },
      ],
      temperature: 0.25,
    }),
  }));
}

async function requestOpenAIOAuthPromptOptimization(
  settings: PromptOptimizerRuntimeSettings,
  userPrompt: string,
): Promise<string> {
  const { fetchWithOptionalProxy } = await import("./proxy");
  const headers: Record<string, string> = {
    Authorization: `Bearer ${settings.bearerToken}`,
    "Content-Type": "application/json",
    Accept: "text/event-stream",
    "OpenAI-Beta": "responses=experimental",
    originator: "codex_cli_rs",
    "User-Agent": openAICodexUserAgent,
  };
  if (settings.chatGPTAccountId) {
    headers["chatgpt-account-id"] = settings.chatGPTAccountId;
  }

  const text = await readUpstreamText("OpenAI OAuth", () => fetchWithOptionalProxy(openAIChatGPTCodexResponsesUrl, {
    method: "POST",
    headers,
    body: JSON.stringify({
      instructions: promptOptimizerSystemPrompt,
      stream: true,
      reasoning: { effort: "medium", summary: "auto" },
      parallel_tool_calls: true,
      include: ["reasoning.encrypted_content"],
      model: settings.model,
      store: false,
      input: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: userPrompt }],
        },
      ],
    }),
  }, settings.openaiOAuthProxyUrl)).catch(async (error: unknown) => {
    if (error instanceof PromptOptimizerError && error.upstreamStatus === 401 && settings.oauthAccountId) {
      const { updateOpenAIOAuthAccountStatus } = await import("./db");
      // 只有管理员看得到账号状态，保留上游的说明：是过期、被撤销还是没有权限，处理办法不同
      updateOpenAIOAuthAccountStatus(settings.oauthAccountId, "error", `提示词优化调用失败：${forRecord(error.details[0], settings.bearerToken)}`);
    }
    throw error;
  });

  return extractOptimizedPrompt(extractOpenAIOAuthTextPayload(text));
}

function extractOpenAIOAuthTextPayload(streamText: string): unknown {
  let outputText = "";
  let lastJson: unknown = null;
  for (const line of streamText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("data:")) {
      continue;
    }
    const data = trimmed.slice("data:".length).trim();
    if (!data || data === "[DONE]") {
      continue;
    }
    try {
      const payload = JSON.parse(data) as {
        type?: string;
        delta?: string;
        response?: unknown;
      };
      lastJson = payload;
      if (payload.type === "response.output_text.delta" && typeof payload.delta === "string") {
        outputText += payload.delta;
      }
      if (payload.type === "response.completed" && payload.response) {
        const completedText = extractTextPayload(payload.response);
        if (completedText) {
          outputText += completedText;
        }
      }
    } catch {
      // Ignore non-JSON SSE payloads.
    }
  }
  return outputText ? { output_text: outputText } : lastJson;
}

/** 上游答复的正文。没有答复或不是成功的状态码时抛出 PromptOptimizerError */
async function readUpstreamText(endpoint: string, send: () => Promise<Response>): Promise<string> {
  let response: Response;
  let text: string;
  try {
    response = await send();
    text = await response.text();
  } catch (error) {
    throw noReplyError(endpoint, error);
  }
  if (!response.ok) {
    throw new PromptOptimizerError(explainUpstreamStatus(response.status), `${endpoint} ${response.status}：${text}`, response.status);
  }
  return text;
}

async function readOptimizerResponse(endpoint: string, send: () => Promise<Response>): Promise<unknown> {
  const text = await readUpstreamText(endpoint, send);
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    throw new PromptOptimizerError(unusableReply, `${endpoint} 返回的不是 JSON：${text}`);
  }
}

class OptimizedPromptResult extends Error {
  prompt: string;

  constructor(prompt: string) {
    super("optimized prompt ready");
    this.prompt = prompt;
  }
}
