import type { Metadata, Viewport } from "next";
import { cookies } from "next/headers";
import "./globals.css";
import "./recharge.css";
import "./palette.css";
import "./themes.css";
import { AppShell } from "@/components/AppShell";
import { getRequestUser } from "@/lib/auth";
import { getPublicSiteSettings } from "@/lib/db";
import { getVisibleNotice } from "@/lib/notice";
import { noticeCookie } from "@/lib/notice-types";
import { readTheme, themeCookie } from "@/lib/themes";

// 站点名称来自运行时环境变量和数据库，不能在构建时固化进静态页面。
export const dynamic = "force-dynamic";

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover", // 配合 env(safe-area-inset-*)
  interactiveWidget: "resizes-content",
};

export function generateMetadata(): Metadata {
  const { siteIcon, siteSubtitle: description, siteTitle: title } = getPublicSiteSettings();
  return {
    title,
    description,
    applicationName: title, // 安装到桌面、固定到任务栏时用的名称
    icons: { icon: siteIcon.url, apple: siteIcon.url }, // 标签页；apple 是苹果手机添加到主屏幕时用的
    openGraph: { type: "website", locale: "zh_CN", siteName: title, title, description }, // 聊天软件里分享链接时的卡片
  };
}

export default async function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  const siteSettings = getPublicSiteSettings();
  const cookieStore = await cookies();
  const theme = readTheme(cookieStore.get(themeCookie)?.value);
  const notice = getVisibleNotice(() => getRequestUser({ cookies: cookieStore }) !== null);
  return (
    <html lang="zh-CN" data-theme={theme}>
      <body>
        <AppShell initialSiteSettings={siteSettings} initialNotice={notice} seenNotice={cookieStore.get(noticeCookie)?.value ?? null}>{children}</AppShell>
      </body>
    </html>
  );
}
