"use client";

import type { ReactNode } from "react";
import { useMailAlert } from "@/components/admin/mail/mail-alert";
import { TabbedAdmin } from "@/components/admin/TabbedAdmin";

const tabs = [
  { key: "site", href: "/admin/settings", label: "站点设置", description: "管理站点品牌、开放注册、注册默认分组和图片自动清理周期。" },
  { key: "mail", href: "/admin/settings/mail", label: "邮件与验证码", description: "填写发信账号，并可以要求新用户注册时填写邮箱验证码。" },
  { key: "notice", href: "/admin/settings/notice", label: "公告", description: "在网站上显示一条公告，可以是页面顶部的横条，也可以是弹窗。" },
] as const;

/** “站点设置”下的各页 */
export function SettingsAdmin({ active, actions, children }: { active: (typeof tabs)[number]["key"]; actions?: ReactNode; children: ReactNode }) {
  const alert = useMailAlert();
  return <TabbedAdmin section="settings" label="站点设置" tabs={tabs} active={active} counts={{ mail: alert ? 1 : 0 }} actions={actions}>{children}</TabbedAdmin>;
}
