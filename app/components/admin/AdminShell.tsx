"use client";

import Link from "next/link";
import { useEffect } from "react";
import type { ReactNode } from "react";
import {
  BarChart3,
  Coins,
  CreditCard,
  Database,
  KeyRound,
  Settings,
  Shield,
  Ticket,
  Users,
} from "lucide-react";
import clsx from "clsx";
import { useAccount } from "@/components/account-context";
import { refreshMailAlert, useMailAlert } from "@/components/admin/mail/mail-alert";
import { refreshOpenEvents, useOpenEvents } from "@/components/admin/recharge/open-events";
import { PhoneSheet } from "@/components/ui/PhoneSheet";
import { AreaIcon } from "@/components/tone";

export type AdminSection = "overview" | "users" | "groups" | "models" | "credits" | "payments" | "cards" | "history" | "settings";

const adminNavItems: Array<{
  section: AdminSection;
  href: string;
  label: string;
  icon: typeof BarChart3;
}> = [
  { section: "overview", href: "/admin", label: "总览", icon: BarChart3 },
  { section: "users", href: "/admin/users", label: "账号管理", icon: Users },
  { section: "groups", href: "/admin/groups", label: "分组与额度", icon: Shield },
  { section: "models", href: "/admin/models", label: "模型与接口", icon: KeyRound },
  { section: "credits", href: "/admin/credits", label: "流水", icon: Coins }, // 前面加积分名称
  { section: "payments", href: "/admin/recharge", label: "充值管理", icon: CreditCard },
  { section: "cards", href: "/admin/redeem", label: "卡密管理", icon: Ticket },
  { section: "history", href: "/admin/history", label: "历史与素材", icon: Database },
  { section: "settings", href: "/admin/settings", label: "站点设置", icon: Settings },
];

export function AdminShell({
  active,
  title,
  description,
  actions,
  children,
}: Readonly<{
  active: AdminSection;
  title: string;
  description: string;
  actions?: ReactNode;
  children: ReactNode;
}>) {
  const { creditUnit } = useAccount();
  const openEvents = useOpenEvents();
  const mailAlert = useMailAlert();
  useEffect(() => {
    refreshOpenEvents();
    refreshMailAlert();
  }, []);
  const labelOf = ({ label, section }: (typeof adminNavItems)[number]): string => (section === "credits" ? `${creditUnit}${label}` : label);
  const current = adminNavItems.find((item) => item.section === active);

  return (
    <section className="admin-console">
      <aside className="admin-console-sidebar" aria-label="管理员后台导航">
        <PhoneSheet label="后台栏目" summary={[current ? labelOf(current) : "", openEvents > 0 ? `${openEvents} 条充值异常` : "", mailAlert ? "注册验证码发不出去" : ""].filter(Boolean).join(" · ")}>
        <nav className="admin-console-nav">
          {adminNavItems.map((item) => {
            const Icon = item.icon;
            return (
              <Link key={item.href} href={item.href} className={clsx("admin-console-link", active === item.section && "active")} data-area={item.section}>
                <Icon size={17} aria-hidden="true" />
                <strong>{labelOf(item)}</strong>
                {item.section === "payments" && openEvents > 0 ? <span className="nav-count" aria-label={`${openEvents} 条异常需要处理`}>{openEvents}</span> : null}
                {item.section === "settings" && mailAlert ? <span className="nav-count" role="img" aria-label="注册验证码发不出去" title="注册验证码发不出去">!</span> : null}
              </Link>
            );
          })}
        </nav>
        </PhoneSheet>
      </aside>

      <div className="admin-console-main">
        <section className="admin-console-heading" data-area={active}>
          <div>
            <h1><AreaIcon area={active} />{title}</h1>
            <p>{description}</p>
          </div>
          {actions ? <div className="admin-console-actions">{actions}</div> : null}
        </section>
        {children}
      </div>
    </section>
  );
}
