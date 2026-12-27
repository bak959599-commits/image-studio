"use client";

import { useState } from "react";
import { useAccount } from "@/components/account-context";
import { apiJson } from "@/components/client-api";
import { usePasswordConfirm } from "@/components/password-confirm";
import { reportFailure } from "@/components/session";
import { Drawer } from "@/components/ui/Drawer";

const title = "退出此账号的其他登录";

/** 登录可能被别人盗用时使用。note 写在按钮旁边；dialog 要放在不会被收起的地方 */
export function useEndOtherSessions() {
  const { user } = useAccount();
  const { confirm, dialog: passwordDialog } = usePasswordConfirm();
  const [answer, setAnswer] = useState<{ text: string; ok: boolean } | null>(null);
  const note =
    user?.role === "admin"
      ? "如果怀疑密码也泄露了，请先在服务器上重设密码，否则对方可以马上重新登录。"
      : "如果怀疑密码也泄露了，请先联系管理员重设密码，否则对方可以马上重新登录。";

  async function start(): Promise<void> {
    try {
      const done = await confirm(
        { title, askFirst: true, action: "退出其他登录", description: `其他设备和浏览器上的登录会立即失效，当前这个保留。${note}` },
        (currentPassword) => apiJson("/api/auth/logout-others", { method: "POST", body: JSON.stringify({ currentPassword }) }),
      );
      if (done) {
        setAnswer({ text: "其他登录已全部退出", ok: true });
      }
    } catch (caught) {
      setAnswer({ text: reportFailure(caught, "没有退出成功", "没有收到结果，其他登录可能已经退出。如果接下来要求重新登录，重新登录即可。"), ok: false });
    }
  }

  const dialog = (
    <>
      {passwordDialog}
      <Drawer center open={answer !== null} title={title} onClose={() => setAnswer(null)}>
        <p className={`action-message ${answer?.ok ? "success" : "error"}`} role="status">{answer?.text}</p>
        <div className="dialog-actions"><button className="button primary" type="button" onClick={() => setAnswer(null)}>知道了</button></div>
      </Drawer>
    </>
  );
  return { title, note, start: () => void start(), dialog };
}
