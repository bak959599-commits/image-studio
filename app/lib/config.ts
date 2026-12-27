import path from "node:path";
import { existsSync, readFileSync } from "node:fs";

loadLocalEnvFiles();

function loadLocalEnvFiles(): void {
  for (const filename of [".env.local", ".env"]) {
    const envPath = path.resolve(process.cwd(), filename);
    if (!existsSync(envPath)) {
      continue;
    }

    const lines = readFileSync(envPath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const match = line.match(/^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)?\s*$/);
      if (!match) {
        continue;
      }
      const key = match[1];
      if (process.env[key] !== undefined) {
        continue;
      }
      process.env[key] = parseEnvValue(match[2] ?? "");
    }
  }
}

function parseEnvValue(value: string): string {
  const trimmed = value.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  const commentIndex = trimmed.search(/\s#/);
  return commentIndex >= 0 ? trimmed.slice(0, commentIndex).trim() : trimmed;
}

function resolvePathFromEnv(value: string | undefined, fallback: string): string {
  if (!value || value.trim() === "") {
    return path.resolve(process.cwd(), fallback);
  }

  if (value.startsWith("file:")) {
    const rawPath = value.slice("file:".length);
    return path.resolve(process.cwd(), rawPath);
  }

  return path.resolve(process.cwd(), value);
}

function readNumberEnv(name: string, fallback: number): number {
  const raw = process.env[name];
  if (!raw) {
    return fallback;
  }

  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : fallback;
}

/** 次数类限制：0 表示不限制，负数或非法值使用默认值 */
function readLimitEnv(name: string, fallback: number): number {
  const value = Math.floor(readNumberEnv(name, fallback));
  return value >= 0 ? value : fallback;
}

function readBooleanEnv(name: string, fallback = false): boolean {
  const raw = process.env[name]?.trim().toLowerCase();
  if (!raw) {
    return fallback;
  }
  return ["1", "true", "yes", "on"].includes(raw);
}

export const appConfig = {
  databasePath: resolvePathFromEnv(process.env.DATABASE_URL, "data/app.db"),
  imageStorageDir: resolvePathFromEnv(process.env.IMAGE_STORAGE_DIR, "data/images"),
  siteName: process.env.SITE_NAME?.trim() || "Image Studio",
  // 用户访问本站的地址；支付平台的通知和跳回地址由它生成，不使用请求里的 Host
  appBaseUrl: process.env.APP_BASE_URL?.trim() || "",
  // SUB2API_* 是旧版变量名，仅作为兼容别名保留。
  imageApiBaseUrl: process.env.IMAGE_API_BASE_URL?.trim() || process.env.SUB2API_BASE_URL?.trim() || "",
  imageApiKey: process.env.IMAGE_API_KEY?.trim() || process.env.SUB2API_API_KEY?.trim() || "",
  // 只用于把旧版单模型配置迁移进模型目录，以及 OpenAI OAuth 模式的默认模型。
  imageModelConfigured: Boolean(process.env.IMAGE_MODEL?.trim()),
  imageModel: process.env.IMAGE_MODEL || "gpt-image-2",
  promptOptimizerModel: process.env.PROMPT_OPTIMIZER_MODEL || "gpt-5.5",
  imageRequestTimeoutMs: readNumberEnv("IMAGE_REQUEST_TIMEOUT_MS", 300_000),
  // 仅在还没有任何账号时生效：设置后，创建首个管理员必须提供该口令。
  adminBootstrapToken: process.env.ADMIN_BOOTSTRAP_TOKEN?.trim() || "",
  // 反向代理写入真实客户端 IP 的请求头，例如 CF-Connecting-IP。
  trustedProxyIpHeader: process.env.TRUSTED_PROXY_IP_HEADER?.trim() || "",
  registerRateLimitPerHour: readLimitEnv("REGISTER_RATE_LIMIT_PER_HOUR", 10),
  promptOptimizerRateLimitPerHour: readLimitEnv("PROMPT_OPTIMIZER_RATE_LIMIT_PER_HOUR", 30),
  maxUploadMb: readNumberEnv("MAX_UPLOAD_MB", 20) > 0 ? readNumberEnv("MAX_UPLOAD_MB", 20) : 20,
  maxActiveTasksPerUser: readLimitEnv("MAX_ACTIVE_TASKS_PER_USER", 4),
  workerPollIntervalMs: readNumberEnv("WORKER_POLL_INTERVAL_MS", 3_000),
  costPerImage: readNumberEnv("COST_PER_IMAGE", 0.04),
  openaiOAuthApiBaseUrl: process.env.OPENAI_OAUTH_API_BASE_URL || "https://api.openai.com/v1",
  openaiOAuthClientId: process.env.OPENAI_OAUTH_CLIENT_ID || "",
  openaiOAuthRedirectUri: process.env.OPENAI_OAUTH_REDIRECT_URI || "",
  openaiOAuthTokenEncryptionKey: process.env.OPENAI_OAUTH_TOKEN_ENCRYPTION_KEY || "",
  // 更新检查默认关闭；配置 UPDATE_REPO 或 UPDATE_CHECK_URL 后才会访问 GitHub。
  updateCheckUrl:
    process.env.UPDATE_CHECK_URL?.trim() ||
    (process.env.UPDATE_REPO?.trim() ? `https://api.github.com/repos/${process.env.UPDATE_REPO.trim()}/releases/latest` : ""),
  updateRepo: process.env.UPDATE_REPO?.trim() || "",
  webUpdateEnabled: readBooleanEnv("WEB_UPDATE_ENABLED"),
};

export const IMAGE_USER_AGENT =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

export const PUBLIC_FILE_PREFIX = "/api/files";
