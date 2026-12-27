"use client";

import { useEffect, useId, useRef, useState } from "react";
import { useAccount } from "@/components/account-context";
import { ApiError, apiJson, isUncertain } from "@/components/client-api";
import { reportFailure } from "@/components/session";
import { DialogNote } from "@/components/ui/DialogNote";
import { Drawer } from "@/components/ui/Drawer";
import { WrapInput } from "@/components/ui/WrapInput";
import type { AdminRechargeOrder } from "@/lib/recharge-types";
import { afterFailure, canSubmit, confirmBody, editNumber, emptyConfirm } from "./confirm-flow";
import { orderUser } from "./labels";
import { adminOrderPath, isOutdated } from "./PlatformCheck";

/**
 * 线下核实入账。商户订单号要由管理员从支付平台的付款记录上抄过来，服务端靠它判断付款属于哪笔订单：
 * 不能预填，也不要在这个窗口里显示这笔订单的订单号或放复制按钮。
 */
export function ConfirmPayment({ order, open, onClose, onDone, onOutdated }: {
  order: AdminRechargeOrder;
  open: boolean;
  onClose: () => void;
  onDone: (order: AdminRechargeOrder, text: string) => void;
  /** 没有得到答复，或订单已经变了：重新读取订单 */
  onOutdated: () => void;
}) {
  const [busy, setBusy] = useState(false);
  return (
    <Drawer center open={open} locked={busy} title="线下核实入账" onClose={onClose}>
      <ConfirmSteps order={order} busy={busy} setBusy={setBusy} onClose={onClose} onDone={onDone} onOutdated={onOutdated} />
    </Drawer>
  );
}

function ConfirmSteps({ order, busy, setBusy, onClose, onDone, onOutdated }: {
  order: AdminRechargeOrder;
  busy: boolean;
  setBusy: (busy: boolean) => void;
  onClose: () => void;
  onDone: (order: AdminRechargeOrder, text: string) => void;
  onOutdated: () => void;
}) {
  const id = useId();
  const { creditUnit, user } = useAccount();
  const [form, setForm] = useState(emptyConfirm);
  const submitting = useRef(false);
  const vouching = form.step === "vouch";
  const passwordRef = useRef<HTMLInputElement | null>(null);
  // 出现密码框时，以及输错之后，焦点放进去，粘贴的密码不会落到别处。不滚动：平台的答复要先看到。
  // 手机上第一次出现时不聚焦，否则弹出的键盘会挡住答复
  useEffect(() => {
    if (!busy && vouching && (form.problem || window.matchMedia("(hover: hover)").matches)) {
      passwordRef.current?.focus({ preventScroll: true });
    }
  }, [busy, form.answer, form.problem, vouching]);
  const isClosed = order.status === "paid" || order.status === "voided"; // 打开窗口之后订单变了

  async function submit(): Promise<void> {
    if (submitting.current || !canSubmit(form)) {
      return;
    }
    submitting.current = true;
    setBusy(true);
    setForm((current) => ({ ...current, problem: "" }));
    try {
      const { order: saved } = await apiJson<{ order: AdminRechargeOrder }>(`${adminOrderPath(order.orderNo)}/confirm`, {
        method: "POST",
        body: JSON.stringify(confirmBody(form)),
      });
      onDone(
        saved,
        saved.paidVia === "manual"
          ? `已由你担保入账，用户得到 ${saved.credits} ${creditUnit}。支付平台没有确认这笔付款，订单会一直标着“平台未确认”，直到平台确认。`
          : `支付平台确认了付款，已经入账，用户得到 ${saved.credits} ${creditUnit}。`,
      );
    } catch (caught) {
      const uncertain = isUncertain(caught); // 服务端可能已经入账，只是答复没有传回来
      const text = reportFailure(caught, "没有入账", "没有收到结果，可能已经入账。请关闭这个窗口，看订单现在的状态，不要去账号管理里加。");
      const { code, status } = caught instanceof ApiError ? caught : { code: null, status: 0 };
      setForm((current) => afterFailure(current, { code, status, text, uncertain }));
      if (uncertain || isOutdated(caught)) {
        onOutdated();
      }
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <form
      className="form-stack"
      autoComplete="off"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <p className="dialog-text">
        这笔订单：¥{order.amount}，{order.credits} {creditUnit}，{orderUser(order)}。<br />
        请登录支付平台的后台，找到用户那条付款记录，把记录上的两个编号抄到下面。
      </p>
      <div className="field">
        <label htmlFor={`${id}-trade`}>系统订单号（交易号）</label>
        {/* 编号很长，要能折行，抄完才好逐位核对 */}
        <WrapInput
          id={`${id}-trade`}
          name="platform-trade-no"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          maxLength={64}
          value={form.tradeNo}
          disabled={busy}
          onChange={(tradeNo) => setForm(editNumber(form, { tradeNo }))}
        />
        <span className="field-hint">支付平台自己的订单号，不是支付宝或微信账单里的编号。</span>
      </div>
      <div className="field">
        <label htmlFor={`${id}-merchant`}>商户订单号</label>
        <WrapInput
          id={`${id}-merchant`}
          name="platform-merchant-order-no"
          autoComplete="off"
          autoCapitalize="off"
          spellCheck={false}
          maxLength={64}
          value={form.merchantOrderNo}
          disabled={busy}
          onChange={(merchantOrderNo) => setForm(editNumber(form, { merchantOrderNo }))}
        />
        <span className="field-hint">必须从那条付款记录上抄。本站靠它判断付款是不是这笔订单的，从本站复制就起不到核对的作用。</span>
      </div>
      <div className="field">
        <label htmlFor={`${id}-note`}>备注（可选，用户看不到）</label>
        <input id={`${id}-note`} className="input" autoComplete="off" maxLength={200} value={form.note} disabled={busy} onChange={(event) => setForm({ ...form, note: event.target.value })} />
      </div>

      {form.answer ? <DialogNote tone="error" note={form.answer} /> : null}

      {vouching ? (
        <div className="vouch-box">
          <label className="check-row">
            <input type="checkbox" checked={form.verified} disabled={busy} onChange={(event) => setForm({ ...form, verified: event.target.checked })} />
            <span>我已在支付平台后台核实，确认收到了这笔钱</span>
          </label>
          <div className="field">
            <label htmlFor={`${id}-password`}>你自己的登录密码</label>
            <input type="text" name="username" autoComplete="username" value={user?.email ?? ""} readOnly hidden />
            <input
              id={`${id}-password`}
              className="input"
              type="password"
              ref={passwordRef}
              autoComplete="current-password"
              value={form.password}
              disabled={busy}
              onChange={(event) => setForm({ ...form, password: event.target.value })}
            />
          </div>
        </div>
      ) : null}
      {form.problem ? <DialogNote tone="error" note={form.problem} /> : null}
      {isClosed ? <DialogNote tone="success" note={order.status === "paid" ? "这笔订单现在已经到账，不用再入账。" : "这笔订单已经作废。"} /> : null}
      {busy ? <DialogNote tone="info" note="正在向支付平台查询，最长约 16 秒，请不要关闭…" /> : null}

      <div className="dialog-actions">
        <button className="button" type="button" onClick={onClose} disabled={busy}>取消</button>
        <button className="button primary" type="submit" disabled={busy || isClosed || !canSubmit(form)}>{busy ? "正在查询…" : vouching ? "由我担保，入账" : "向平台核实并入账"}</button>
      </div>
    </form>
  );
}
