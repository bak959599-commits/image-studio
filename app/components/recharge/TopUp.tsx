"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import Link from "next/link";
import { useAccount } from "@/components/account-context";
import { ApiError, apiJson, isUncertain } from "@/components/client-api";
import { reportFailure } from "@/components/session";
import { AreaIcon } from "@/components/tone";
import type { RechargeOptions, RechargeOrder } from "@/lib/recharge-types";
import type { RedeemOptions } from "@/lib/redeem-types";
import { AccountSwitchNotice, useAssertSame } from "./account-switch";
import { readAmount, shortYuan } from "./amount";
import { waitingOrder } from "./order-text";
import { payingOrder } from "./paying-order";
import { RecordList } from "./RecordList";
import { goToPayment, useRecords, useRestored } from "./recharge-shared";
import { RedeemCard } from "./RedeemCard";

type OpenOptions = Extract<RechargeOptions, { enabled: true }>;

/** 增加积分的方式。只有一种开启时直接显示它的内容，两种以上才显示切换 */
interface Way {
  key: string;
  label: string;
  content: ReactNode;
}

export function TopUp() {
  const { creditUnit, user } = useAccount();
  const [options, setOptions] = useState<{ recharge: RechargeOptions; redeem: RedeemOptions } | null>(null);
  const [problem, setProblem] = useState("");
  const [wayKey, setWayKey] = useState("");
  const records = useRecords();
  const { orders, problem: recordsProblem, reload } = records;

  const loadOptions = useCallback(() => {
    Promise.all([apiJson<RechargeOptions>("/api/recharge/options"), apiJson<RedeemOptions>("/api/redeem")])
      .then(([recharge, redeem]) => {
        setOptions({ recharge, redeem });
        setProblem("");
      })
      .catch((caught: unknown) => setProblem(reportFailure(caught, "充值选项没有加载出来")));
  }, []);
  useEffect(loadOptions, [loadOptions]);

  const [waiting, setWaiting] = useState<string | null>(null);
  useEffect(() => {
    if (orders === null && !recordsProblem) {
      return; // 还不知道记下的那笔有没有到账
    }
    const { clearSaved, orderNo } = waitingOrder(payingOrder.read(), orders);
    if (clearSaved) {
      payingOrder.clear();
    }
    setWaiting(orderNo);
  }, [orders, recordsProblem]);

  const ways: Way[] = [];
  if (options?.recharge.enabled) {
    ways.push({ key: "online", label: "在线支付", content: <OnlinePayment options={options.recharge} onClosed={loadOptions} onReturn={reload} /> });
  }
  if (options?.redeem.enabled) {
    ways.push({ key: "card", label: "卡密兑换", content: <RedeemCard options={options.redeem} onClosed={loadOptions} /> });
  }
  const way = ways.find(({ key }) => key === wayKey) ?? ways[0];

  return (
    <div className="recharge-page">
      <section className="page-heading" data-area="topup">
        <div>
          <h1><AreaIcon area="topup" />{way?.key === "card" && ways.length === 1 ? "兑换卡密" : "充值"}</h1>
          <p>得到的{creditUnit}进入余额，不会过期，每月额度用完后使用。</p>
        </div>
      </section>

      <AccountSwitchNotice />
      {waiting ? (
        <div className="action-message info recharge-waiting" role="status">
          <span>有一笔订单等待确认</span>
          <Link className="button" href={`/recharge?order=${waiting}`}>查看</Link>
        </div>
      ) : null}
      {problem ? <p className="action-message error" role="alert">{problem}</p> : null}

      {options === null && !problem ? <p className="recharge-loading" role="status">正在加载…</p> : null}
      {options !== null && !way ? (
        <section className="panel recharge-closed">
          <h2>暂未开放充值</h2>
          <p>需要更多{creditUnit}时，请联系管理员。当前账号：{user?.name}（{user?.email}）</p>
        </section>
      ) : null}
      {ways.length > 1 ? (
        <div className="segmented recharge-ways" role="group" aria-label="充值方式" data-count={ways.length}>
          {ways.map(({ key, label }) => (
            <button key={key} type="button" className={key === way?.key ? "active" : undefined} aria-pressed={key === way?.key} onClick={() => setWayKey(key)}>{label}</button>
          ))}
        </div>
      ) : null}
      {way?.content}

      {orders === null || orders.length > 0 || recordsProblem ? <RecordList records={records} /> : null}
    </div>
  );
}

function OnlinePayment({ options, onClosed, onReturn }: { options: OpenOptions; onClosed: () => void; onReturn: () => void }) {
  const { creditUnit, user } = useAccount();
  const assertSame = useAssertSame();
  const { maxAmount, methods, minAmount, presets } = options;
  const [preset, setPreset] = useState<string | null>(presets[0]?.amount ?? null);
  const [custom, setCustom] = useState("");
  const [payType, setPayType] = useState(methods[0]?.type ?? "");
  const [step, setStep] = useState<"idle" | "ordering" | "leaving">("idle");
  const [error, setError] = useState("");
  const submitting = useRef(false);

  const entry = readAmount(preset ?? custom, options);
  const chosen = "amount" in entry ? entry : null;
  const amountProblem = "problem" in entry ? entry.problem : "";
  const method = methods.find(({ type }) => type === payType);

  useRestored(useCallback(() => {
    submitting.current = false;
    setStep("idle");
    onReturn(); // 刚下的单要出现在记录和提示里
  }, [onReturn]));

  async function submit(): Promise<void> {
    if (!chosen || !method || submitting.current) {
      return;
    }
    submitting.current = true;
    setStep("ordering");
    setError("");
    try {
      await assertSame("充值到");
      const { order } = await apiJson<{ order: RechargeOrder }>("/api/recharge/orders", {
        method: "POST",
        body: JSON.stringify({ amount: chosen.amount, payType: method.type }),
      });
      setStep("leaving");
      goToPayment(order.orderNo, order.payUrl ?? "");
    } catch (caught) {
      submitting.current = false;
      setStep("idle");
      setError(reportFailure(caught, "下单没有成功", "没有收到结果，可能已经下了单。请先看下面的充值记录，有刚才这一笔就点“继续付款”，不用重新下单。"));
      if (isUncertain(caught)) {
        onReturn();
      }
      if (caught instanceof ApiError && (caught.code === "recharge_disabled" || caught.code === "invalid_pay_type")) {
        onClosed();
      }
    }
  }

  return (
    <form
      className="panel recharge-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <fieldset className="recharge-choices">
        <legend>充值金额</legend>
        <div className="choice-grid">
          {presets.map(({ amount, credits }) => (
            <label className="choice" key={amount}>
              <input type="radio" name="amount" checked={preset === amount} onChange={() => setPreset(amount)} />
              <strong>{shortYuan(amount)}</strong>
              <small>{credits} {creditUnit}</small>
            </label>
          ))}
          <label className="choice">
            <input type="radio" name="amount" checked={preset === null} onChange={() => setPreset(null)} />
            <strong>其他金额</strong>
            <small>{shortYuan(minAmount)}–{shortYuan(maxAmount)}</small>
          </label>
        </div>
        {preset === null ? (
          <div className="field recharge-custom">
            <label htmlFor="customAmount">金额（元）</label>
            <input
              id="customAmount"
              className="input"
              inputMode="decimal"
              autoComplete="off"
              autoFocus={presets.length > 0} // 刚点了“其他金额”
              value={custom}
              placeholder={`${minAmount} 到 ${maxAmount}`}
              aria-invalid={amountProblem !== ""}
              aria-describedby="customAmountHint"
              onChange={(event) => setCustom(event.target.value)}
            />
            <span id="customAmountHint" className={amountProblem ? "field-hint error-text" : "field-hint"}>
              {amountProblem || (chosen ? `可得 ${chosen.credits} ${creditUnit}` : `1 元 = ${options.creditsPerYuan} ${creditUnit}`)}
            </span>
          </div>
        ) : null}
      </fieldset>

      <fieldset className="recharge-choices">
        <legend>支付方式</legend>
        <div className="choice-grid">
          {methods.map(({ label, type }) => (
            <label className="choice" key={type}>
              <input type="radio" name="payType" checked={payType === type} onChange={() => setPayType(type)} />
              <strong>{label}</strong>
            </label>
          ))}
        </div>
      </fieldset>

      <div className="recharge-summary">
        <dl className="detail-list">
          <div><dt>充值到</dt><dd>{user?.name}（{user?.email}）</dd></div>
          <div><dt>到账</dt><dd>{chosen ? `${chosen.credits} ${creditUnit}` : "—"}</dd></div>
          <div className="recharge-total"><dt>需付</dt><dd>{chosen ? `¥${chosen.amount}` : "—"}</dd></div>
        </dl>
        <button className="button primary" type="submit" disabled={!chosen || !method || step !== "idle"}>
          {step === "ordering" ? "正在下单…" : step === "leaving" ? "正在跳转到支付页面…" : `去付款${chosen ? ` ¥${chosen.amount}` : ""}`}
        </button>
        {error ? <p className="action-message error" role="alert">{error}</p> : null}
        <p className="field-hint">请在 {options.expiresInMinutes} 分钟内付款。付款后回到本站，一般几秒内到账。</p>
      </div>
    </form>
  );
}
