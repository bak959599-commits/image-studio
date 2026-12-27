"use client";

import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useSearchParams } from "next/navigation";
import { LogIn, Sparkles, UserPlus } from "lucide-react";
import clsx from "clsx";
import { useAccount } from "@/components/account-context";
import { FeedbackField, FeedbackProvider, useActionFeedback } from "@/components/action-feedback";
import { ApiError, apiJson, errorText } from "@/components/client-api";
import { takeLoginNotice } from "@/components/session";
import { safeNextUrl } from "@/lib/next-url";
import type { CurrentUser } from "@/lib/types";
import { EmailCodeField } from "./EmailCodeField";
import { registerField } from "./register-fields";

type AuthMode = "login" | "register";

interface AuthResponse {
  user: CurrentUser | null;
}

interface SiteSettingsResponse {
  settings: {
    registrationEnabled: boolean;
    bootstrapTokenRequired: boolean;
    emailCodeRequired: boolean;
  };
}

export function AuthClient() {
  const { report, state } = useActionFeedback();
  return (
    <FeedbackProvider value={state}>
      <AuthPanel hasProblem={state.feedback?.tone === "error"} report={report} />
    </FeedbackProvider>
  );
}

/** hasProblem：有一格正标着错误 */
function AuthPanel({ hasProblem, report }: { hasProblem: boolean; report: ReturnType<typeof useActionFeedback>["report"] }) {
  const searchParams = useSearchParams();
  const initialMode = useMemo<AuthMode>(
    () => (searchParams.get("mode") === "register" || searchParams.has("bootstrap") ? "register" : "login"),
    [searchParams],
  );
  const [mode, setMode] = useState<AuthMode>(initialMode);
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [password, setPassword] = useState("");
  const [registrationEnabled, setRegistrationEnabled] = useState(true);
  const [bootstrapToken, setBootstrapToken] = useState(() => searchParams.get("bootstrap") ?? "");
  const [bootstrapTokenRequired, setBootstrapTokenRequired] = useState(false);
  const [emailCodeRequired, setEmailCodeRequired] = useState(false);
  const [emailCode, setEmailCode] = useState("");
  const { siteSubtitle } = useAccount();
  const [error, setError] = useState("");
  const [notice, setNotice] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const reason = takeLoginNotice();
    if (reason) {
      setNotice(reason);
    }
  }, []);

  useEffect(() => {
    setMode(registrationEnabled ? initialMode : "login");
  }, [initialMode, registrationEnabled]);

  // 口令只用于预填，立即从地址栏移除，避免留在浏览器历史和截图里。
  useEffect(() => {
    if (searchParams.has("bootstrap")) {
      const rest = new URLSearchParams(searchParams);
      rest.delete("bootstrap");
      rest.set("mode", "register");
      window.history.replaceState(null, "", `${window.location.pathname}?${rest}`);
    }
  }, [searchParams]);

  useEffect(() => {
    apiJson<SiteSettingsResponse>("/api/site-settings")
      .then((payload) => {
        setBootstrapTokenRequired(payload.settings.bootstrapTokenRequired);
        setEmailCodeRequired(payload.settings.emailCodeRequired);
        setRegistrationEnabled(payload.settings.registrationEnabled);
      })
      .catch(() => undefined);

    apiJson<AuthResponse>("/api/auth/me")
      .then((payload) => {
        if (payload.user) {
          window.location.replace(safeNextUrl(searchParams.get("next"), window.location.origin));
        }
      })
      .catch(() => undefined);
    // 只在打开页面时检查一次
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** 开始改正之后，格子上的错误就不用再留着 */
  function clearProblem(): void {
    if (hasProblem) {
      report(null);
    }
  }

  function changeCode(value: string): void {
    setEmailCode(value);
    clearProblem();
  }

  async function submit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    setBusy(true);
    setError("");
    report(null);

    try {
      await apiJson<AuthResponse>(mode === "login" ? "/api/auth/login" : "/api/auth/register", {
        method: "POST",
        body: JSON.stringify(
          mode === "login"
            ? { email, password }
            : {
                email,
                name,
                password,
                bootstrapToken: bootstrapTokenRequired ? bootstrapToken.trim() : undefined,
                emailCode: emailCodeRequired ? emailCode : undefined,
              },
        ),
      });
      // 必须原样使用返回的地址，不能自己取路径去拼，原因见 lib/next-url.ts
      window.location.replace(safeNextUrl(searchParams.get("next"), window.location.origin));
    } catch (caught) {
      const text = errorText(caught, mode === "login" ? "登录没有成功" : "注册没有成功");
      const code = caught instanceof ApiError ? caught.code : null;
      // 打开页面之后管理员才开启的，或者打开时没有读到站点设置：把那一格显示出来
      const needsCode = emailCodeRequired || code === "email_code_required";
      setEmailCodeRequired(needsCode);
      const field = mode === "register" && needsCode ? registerField(code ?? (caught instanceof ApiError && caught.status === 409 ? "email_taken" : null), null) : null;
      if (field) {
        report({ anchor: "register", tone: "error", text, field });
      } else {
        setError(text);
      }
      setBusy(false);
    }
  }

  return (
    <section className="auth-layout">
      <div className="auth-copy">
        <span className="badge">
          <Sparkles size={13} aria-hidden="true" />
          {siteSubtitle}
        </span>
        <h1>进入生成工作台</h1>
        <p>
          {registrationEnabled
            ? "首个注册账号会自动成为管理员，后续账号进入默认分组，可在后台调整角色、分组和每月生成额度。"
            : "当前站点未开放自助注册，请使用管理员创建的账号登录。"}
        </p>
      </div>

      <form className="panel auth-card" onSubmit={submit}>
        <div className="panel-header">
          <div>
            <h2>{mode === "login" ? "账号登录" : "账号注册"}</h2>
            <p>{mode === "login" ? "使用邮箱和密码进入系统" : "创建一个新成员账号"}</p>
          </div>
        </div>
        <div className="panel-body form-stack">
          {notice ? <p className="action-message info" role="status">{notice}</p> : null}
          <div className={clsx("segmented auth-tabs", !registrationEnabled && "single")}>
            <button
              type="button"
              className={clsx(mode === "login" && "active")}
              onClick={() => setMode("login")}
            >
              <LogIn size={16} aria-hidden="true" />
              登录
            </button>
            {registrationEnabled ? (
              <button
                type="button"
                className={clsx(mode === "register" && "active")}
                onClick={() => setMode("register")}
              >
                <UserPlus size={16} aria-hidden="true" />
                注册
              </button>
            ) : null}
          </div>

          {mode === "register" && bootstrapTokenRequired ? (
            <div className="field">
              <label htmlFor="bootstrapToken">初始化口令</label>
              {/* 故意用明文输入框：密码框会被浏览器的密码管理器自动填充，把口令覆盖成账号密码。
                  口令是一次性的，首个管理员创建后即失效。 */}
              <input
                id="bootstrapToken"
                name="bootstrap-token"
                className="input"
                type="text"
                value={bootstrapToken}
                onChange={(event) => setBootstrapToken(event.target.value)}
                autoComplete="off"
                autoCapitalize="off"
                autoCorrect="off"
                spellCheck={false}
                data-1p-ignore
                data-lpignore="true"
                data-bwignore
                required
              />
              <span className="field-hint">
                创建首个管理员需要部署时设置的口令（不是账号密码），创建后不再需要。
              </span>
            </div>
          ) : null}

          {mode === "register" ? (
            <div className="field">
              <label htmlFor="name">名称</label>
              <input
                id="name"
                className="input"
                value={name}
                onChange={(event) => setName(event.target.value)}
                autoComplete="name"
                required
              />
            </div>
          ) : null}

          <FeedbackField name="email">
            <div className="field">
              <label htmlFor="email">邮箱</label>
              <input
                id="email"
                className="input"
                type="email"
                value={email}
                onChange={(event) => {
                  setEmail(event.target.value);
                  clearProblem();
                }}
                autoComplete="email"
                required
              />
            </div>
          </FeedbackField>

          {mode === "register" && emailCodeRequired ? <EmailCodeField email={email} value={emailCode} onChange={changeCode} onNotNeeded={() => setEmailCodeRequired(false)} report={report} /> : null}

          <div className="field">
            <label htmlFor="password">密码</label>
            <input
              id="password"
              className="input"
              type="password"
              value={password}
              onChange={(event) => setPassword(event.target.value)}
              autoComplete={mode === "login" ? "current-password" : "new-password"}
              minLength={mode === "register" ? 8 : 1}
              required
            />
          </div>

          <button className="button primary" type="submit" disabled={busy}>
            {mode === "login" ? <LogIn size={16} aria-hidden="true" /> : <UserPlus size={16} aria-hidden="true" />}
            {busy ? "处理中" : mode === "login" ? "登录" : "注册"}
          </button>

          <div className={clsx("toast-line", error && "error")}>{error}</div>
        </div>
      </form>
    </section>
  );
}
