"use client";

import Link from "next/link";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LogOut } from "lucide-react";
import clsx from "clsx";
import { AccountContext, topUpLabel } from "@/components/account-context";
import { BrandMark } from "@/components/BrandMark";
import { FundsBadge } from "@/components/FundsBadge";
import { MainNav } from "@/components/MainNav";
import type { NavItem } from "@/components/MainNav";
import { apiJson } from "@/components/client-api";
import { NoticeBar, NoticeButton, NoticeDialog } from "@/components/notice/SiteNotice";
import { useNotice } from "@/components/notice/use-notice";
import { payingOrder } from "@/components/recharge/paying-order";
import { loginHref } from "@/components/session";
import { useKeyboardInset } from "@/components/ui/use-keyboard-inset";
import { ignoreHeldEnter } from "@/components/ui/held-enter";
import { rememberFocus } from "@/components/ui/return-focus";
import { ignoreStraySecondClicks } from "@/components/ui/second-click";
import { usePageVisible } from "@/components/ui/use-page-visible";
import type { SiteNotice } from "@/lib/notice-types";
import type { SiteIcon } from "@/lib/site-icon-types";
import type { CurrentUser } from "@/lib/types";

interface SiteSettings {
  siteTitle: string;
  siteSubtitle: string;
  registrationEnabled: boolean;
  bootstrapTokenRequired: boolean;
  creditUnit: string;
  creditShowYuan: boolean;
  rechargeEnabled: boolean;
  redeemEnabled: boolean;
  /** 网站退回旧版本时没有这一项，已经打开的页面不能因此出错 */
  siteIcon?: SiteIcon;
}

interface AuthResponse {
  user: CurrentUser | null;
}

interface SiteSettingsResponse {
  settings: SiteSettings;
  notice?: SiteNotice | null;
}

const navItems: NavItem[] = [
  { href: "/", label: "生成工作台", area: "workbench" },
  { href: "/history", label: "历史记录", area: "history" },
  { href: "/canvas", label: "画布", area: "canvas" },
  { href: "/cases", label: "案例中心", area: "cases" },
  { href: "/templates", label: "模板管理", area: "templates" },
  { href: "/admin", label: "管理员后台", area: "admin" },
];

export function AppShell({
  children,
  initialSiteSettings,
  initialNotice,
  seenNotice,
}: Readonly<{
  children: React.ReactNode;
  initialSiteSettings: SiteSettings;
  initialNotice: SiteNotice | null;
  /** 这个浏览器关掉过的是哪一版公告 */
  seenNotice: string | null;
}>) {
  const pathname = usePathname();
  const router = useRouter();
  useKeyboardInset();
  const [user, setUser] = useState<CurrentUser | null>(null);
  const [authLoaded, setAuthLoaded] = useState(false);
  const [siteSettings, setSiteSettings] = useState(initialSiteSettings);
  const [expired, setExpired] = useState(false);
  const leaving = useRef(false);
  const { receive: receiveNotice, ...notice } = useNotice(initialNotice, seenNotice);

  useEffect(() => {
    document.title = siteSettings.siteTitle;
  }, [siteSettings.siteTitle]);

  // 换了图标之后，已经打开的页面不用刷新，标签页上的图标就跟着换
  const siteIconUrl = siteSettings.siteIcon?.url ?? null;
  const siteIconCustom = siteSettings.siteIcon?.custom ?? false;
  useEffect(() => {
    if (siteIconUrl) {
      showTabIcon(siteIconUrl);
    }
  }, [siteIconUrl]);

  useEffect(() => ignoreStraySecondClicks(), []);
  useEffect(() => ignoreHeldEnter(), []);
  useEffect(() => rememberFocus(), []);

  const refreshSite = useCallback(() => {
    apiJson<SiteSettingsResponse>("/api/site-settings")
      .then((payload) => {
        setSiteSettings(payload.settings);
        receiveNotice(payload.notice ?? null); // 网站退回旧版本时没有这一项，已经打开的页面不能因此出错
      })
      .catch(() => undefined);
  }, [receiveNotice]);

  useEffect(() => {
    apiJson<AuthResponse>("/api/auth/me")
      .then((payload) => setUser(payload.user))
      .catch(() => setUser(null))
      .finally(() => setAuthLoaded(true));
    refreshSite();
  }, [refreshSite]);

  useEffect(() => {
    if (!authLoaded || user || pathname === "/login" || leaving.current) {
      return;
    }
    // 登录后回到这里：付款后平台可能在另一个没有登录的浏览器里打开结果页
    router.replace(loginHref(window.location.pathname + window.location.search));
  }, [authLoaded, pathname, router, user]);

  async function logout(): Promise<void> {
    leaving.current = true; // 自己点的退出，不用回到这个页面
    await apiJson("/api/auth/logout", { method: "POST" }).catch(() => undefined);
    payingOrder.clear();
    setUser(null);
    window.location.href = "/login";
  }

  const readAccount = useCallback(async (stay: boolean): Promise<void> => {
    try {
      const { user: current } = await apiJson<AuthResponse>("/api/auth/me");
      setExpired(current === null && stay);
      if (current || !stay) {
        setUser(current); // 为空时上面的 effect 会转到登录页
      }
    } catch {
      // 只是没有读到，不代表退出了
    }
  }, []);
  const refreshAccount = useCallback(() => readAccount(false), [readAccount]);
  const checkAccount = useCallback(() => readAccount(true), [readAccount]);

  // 在另一个标签页充值后切回来，余额要是新的；期间也可能发了公告
  const visible = usePageVisible();
  const wasHidden = useRef(false);
  useEffect(() => {
    if (visible && wasHidden.current) {
      void checkAccount();
      refreshSite();
    }
    wasHidden.current = !visible;
  }, [checkAccount, refreshSite, visible]);

  const { creditShowYuan, creditUnit, rechargeEnabled, redeemEnabled, siteSubtitle } = siteSettings;
  const account = useMemo(
    () => ({ user, siteSubtitle, siteIconUrl, siteIconCustom, creditUnit, creditShowYuan, rechargeEnabled, redeemEnabled, refreshAccount, checkAccount, refreshSite }),
    [checkAccount, creditShowYuan, creditUnit, rechargeEnabled, redeemEnabled, refreshAccount, refreshSite, siteIconCustom, siteIconUrl, siteSubtitle, user],
  );

  const isAdmin = user?.role === "admin";
  const visibleNavItems = useMemo(() => navItems.filter((item) => item.href !== "/admin" || isAdmin), [isAdmin]);
  const activeHref = visibleNavItems.find((item) => (item.href === "/" ? pathname === "/" : pathname.startsWith(item.href)))?.href ?? null;

  return (
    <AccountContext.Provider value={account}>
    <div className="app-shell">
      <header className="topbar">
        <Link href="/" className="brand" aria-label="返回生成工作台">
          <BrandMark iconUrl={siteIconCustom ? siteIconUrl : null} />
          <span>
            <strong>{siteSettings.siteTitle}</strong>
            <small>{siteSettings.siteSubtitle}</small>
          </span>
        </Link>

        <div className="topbar-actions">
          {user ? (
            <MainNav items={visibleNavItems} activeHref={activeHref} />
          ) : (
            <Suspense fallback={null}>
              <AuthNav registrationEnabled={siteSettings.registrationEnabled} onNotice={notice.reopen} />
            </Suspense>
          )}

          {user ? (
            <div className="account-bar">
              <FundsBadge user={user} creditUnit={creditUnit} showYuan={creditShowYuan} topUp={topUpLabel(siteSettings)} onNotice={notice.reopen} onLogout={() => void logout()} />
              {notice.reopen ? <NoticeButton onClick={notice.reopen} /> : null}
              <button className="icon-button ghost" type="button" onClick={logout} aria-label="退出登录" title="退出登录">
                <LogOut size={16} aria-hidden="true" />
              </button>
            </div>
          ) : null}
        </div>
      </header>
      {notice.bar ? <NoticeBar key={notice.bar.version} notice={notice.bar} onClose={notice.close} /> : null}
      {expired && pathname !== "/login" ? (
        <div className="session-expired" role="alert">
          <span>登录已经过期，页面上的内容还在。在新标签页登录后回到这里，就可以接着用。</span>
          {/* 新标签页：在这一页跳走的话，没有提交的提示词和参考图就没了 */}
          <a className="button" href={loginHref(window.location.pathname + window.location.search)} target="_blank" rel="noopener">去登录</a>
        </div>
      ) : null}
      <main className="main-content">{authLoaded && (user || pathname === "/login") ? children : null}</main>
      <NoticeDialog {...notice.dialog} />
    </div>
    </AccountContext.Provider>
  );
}

function showTabIcon(url: string): void {
  for (const link of document.querySelectorAll('link[rel="icon"], link[rel="apple-touch-icon"]')) {
    if (link.getAttribute("href") !== url) {
      link.setAttribute("href", url);
    }
  }
}

/** 没有登录时的“登录”“注册”。地址里已有的 next（登录后回到哪里）要留着，否则点一下就丢了 */
function AuthNav({ registrationEnabled, onNotice }: { registrationEnabled: boolean; onNotice: (() => void) | null }) {
  const pathname = usePathname();
  const next = useSearchParams().get("next");
  const suffix = next ? `next=${encodeURIComponent(next)}` : "";
  return (
    <nav className="main-nav" aria-label="认证导航">
      <Link href={suffix ? `/login?${suffix}` : "/login"} className={clsx("nav-link", pathname === "/login" && "active")}>
        <span>登录</span>
      </Link>
      {registrationEnabled ? (
        <Link href={`/login?mode=register${suffix && `&${suffix}`}`} className="nav-link">
          <span>注册</span>
        </Link>
      ) : null}
      {onNotice ? <button type="button" className="nav-link" onClick={onNotice}>公告</button> : null}
    </nav>
  );
}
