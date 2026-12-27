"use client";

import { useId, useState } from "react";
import { useAccount } from "@/components/account-context";
import { apiJson, isUncertain } from "@/components/client-api";
import { DetailList } from "@/components/recharge/recharge-shared";
import { reportFailure } from "@/components/session";
import { DialogNote } from "@/components/ui/DialogNote";
import { Drawer } from "@/components/ui/Drawer";
import { rechargeReviewResults } from "@/lib/recharge-types";
import type { AdminRechargeOrder, RechargeReviewResult } from "@/lib/recharge-types";
import { orderUser, reviewLabels } from "./labels";
import { adminOrderPath, isOutdated } from "./PlatformCheck";

interface DialogProps {
  order: AdminRechargeOrder;
  open: boolean;
  onClose: () => void;
  onDone: (order: AdminRechargeOrder, text: string) => void;
  /** 订单已经变了：重新读取 */
  onOutdated: () => void;
}

/** 提交一次操作：进行中不能关闭，失败时把原因留在窗口里 */
function useSubmit({ order, onDone, onOutdated }: Pick<DialogProps, "order" | "onDone" | "onOutdated">, action: "void" | "review", failure: string) {
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState("");
  async function submit(body: unknown, describe: (order: AdminRechargeOrder) => string): Promise<void> {
    setBusy(true);
    setProblem("");
    try {
      const { order: saved } = await apiJson<{ order: AdminRechargeOrder }>(`${adminOrderPath(order.orderNo)}/${action}`, { method: "POST", body: JSON.stringify(body) });
      onDone(saved, describe(saved));
    } catch (caught) {
      setProblem(reportFailure(caught, failure, "没有收到结果，可能已经做了。请关闭这个窗口，看订单现在的状态。"));
      if (isUncertain(caught) || isOutdated(caught)) {
        onOutdated();
      }
    } finally {
      setBusy(false);
    }
  }
  return { busy, problem, submit };
}

const OrderLine = ({ order }: { order: AdminRechargeOrder }) => (
  <DetailList items={[["订单号", <span key="orderNo" className="order-number">{order.orderNo}</span>], ["金额", `¥${order.amount}`], ["用户", orderUser(order)]]} />
);

/** 作废：不能恢复，打开窗口、填写原因、再点一次才执行 */
export function VoidOrder(props: DialogProps) {
  const id = useId();
  const { creditUnit } = useAccount();
  const { busy, problem, submit } = useSubmit(props, "void", "作废没有成功");
  const [reason, setReason] = useState("");
  return (
    <Drawer center open={props.open} locked={busy} title="作废这笔订单" onClose={props.onClose}>
      <form
        className="form-stack"
        onSubmit={(event) => {
          event.preventDefault();
          void submit({ reason: reason.trim() }, () => "订单已作废。需要退款时，现在可以到支付平台退款了。");
        }}
      >
        <OrderLine order={props.order} />
        <p className="action-message error"><strong>作废之后不能恢复。</strong>用户不能再付这一笔，付了也不会到账。</p>
        <ul className="dialog-list">
          <li>要给没有到账的订单退款：先在这里作废，再到支付平台退款。顺序反了，平台可能重发“付款成功”的通知，用户既拿回了钱又得到{creditUnit}。</li>
          <li>钱收到了，但不能线下核实入账（例如金额不符），决定给{creditUnit}：先作废，再用账号管理的“调整余额”补，备注写上订单号。</li>
        </ul>
        <div className="field">
          <label htmlFor={id}>作废原因（必填，用户看不到）</label>
          <input id={id} className="input" autoComplete="off" maxLength={200} value={reason} disabled={busy} placeholder="例如：用户付错，准备在平台退款" onChange={(event) => setReason(event.target.value)} />
        </div>
        {problem ? <DialogNote tone="error" note={problem} /> : null}
        <div className="dialog-actions">
          <button className="button" type="button" onClick={props.onClose} disabled={busy}>取消</button>
          <button className="button danger" type="submit" disabled={busy || !reason.trim()}>{busy ? "正在作废…" : "确定作废，不能恢复"}</button>
        </div>
      </form>
    </Drawer>
  );
}

/** 标记核实结果：只记录结论，不加减积分。可以重复标记，以最后一次为准 */
export function ReviewOrder(props: DialogProps) {
  const id = useId();
  const { creditUnit } = useAccount();
  const { busy, problem, submit } = useSubmit(props, "review", "标记没有成功");
  const [result, setResult] = useState<RechargeReviewResult | null>(null);
  const [note, setNote] = useState("");
  const meanings: Record<RechargeReviewResult, string> = {
    received: "到支付平台后台看过，钱确实收到了。",
    reclaimed: `没有收到钱或已经退款，${creditUnit}已经用“调整余额”扣回。`,
  };
  return (
    <Drawer center open={props.open} locked={busy} title="标记核实结果" onClose={props.onClose}>
      <form
        className="form-stack"
        onSubmit={(event) => {
          event.preventDefault();
          void submit({ result, note: note.trim() }, ({ review }) => `已标记为“${review ? reviewLabels[review.result] : ""}”。`);
        }}
      >
        <OrderLine order={props.order} />
        <p className="action-message info">这里只记下结论，<strong>不会加减{creditUnit}</strong>。要扣回的，先到账号管理用“调整余额”扣完（备注写上订单号），再回来标记“已扣回”；余额不够、只扣回一部分的，写在备注里。</p>
        <div className="choice-list" role="radiogroup" aria-label="核实结果">
          {rechargeReviewResults.map((value) => (
            <label className="choice" key={value}>
              <input type="radio" name={id} checked={result === value} disabled={busy} onChange={() => setResult(value)} />
              <strong>{reviewLabels[value]}</strong>
              <small>{meanings[value]}</small>
            </label>
          ))}
        </div>
        <div className="field">
          <label htmlFor={`${id}-note`}>备注（可选，用户看不到）</label>
          <input id={`${id}-note`} className="input" autoComplete="off" maxLength={200} value={note} disabled={busy} onChange={(event) => setNote(event.target.value)} />
        </div>
        {problem ? <DialogNote tone="error" note={problem} /> : null}
        <div className="dialog-actions">
          <button className="button" type="button" onClick={props.onClose} disabled={busy}>取消</button>
          <button className="button primary" type="submit" disabled={busy || !result}>{busy ? "正在保存…" : "保存标记"}</button>
        </div>
      </form>
    </Drawer>
  );
}
