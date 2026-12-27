"use client";

import { useRef, useState } from "react";
import Link from "next/link";
import { useAccount } from "@/components/account-context";
import { ApiError, apiJson } from "@/components/client-api";
import { reportFailure } from "@/components/session";
import type { RedeemOptions, RedeemResult } from "@/lib/redeem-types";
import { useAssertSame } from "./account-switch";
import { describeRedeemFailure, shopHost } from "./redeem-flow";
import type { RedeemOutcome } from "./redeem-flow";

type OpenOptions = Extract<RedeemOptions, { enabled: true }>;

/** 兑换卡密。onClosed 在提交时发现兑换已经关闭后调用 */
export function RedeemCard({ options: { description, purchaseUrl }, onClosed }: { options: OpenOptions; onClosed: () => void }) {
  const { creditUnit, refreshAccount, user } = useAccount();
  const assertSame = useAssertSame();
  const [code, setCode] = useState("");
  const [busy, setBusy] = useState(false);
  const [outcome, setOutcome] = useState<RedeemOutcome | null>(null);
  const submitting = useRef(false);
  const host = shopHost(purchaseUrl);

  async function submit(): Promise<void> {
    if (submitting.current || !code.trim()) {
      return;
    }
    submitting.current = true;
    setBusy(true);
    setOutcome(null);
    try {
      await assertSame("兑换到");
      // 原样提交：大小写、空格、短横线和全角都由服务端处理
      const result = await apiJson<RedeemResult>("/api/redeem", { method: "POST", body: JSON.stringify({ code }) });
      setOutcome({ kind: "done", result });
      setCode("");
      refreshAccount();
    } catch (caught) {
      if (caught instanceof ApiError && caught.status === 401) {
        reportFailure(caught, "请重新登录");
      }
      const failure = describeRedeemFailure(caught);
      setOutcome(failure);
      if (failure.kind !== "failed") {
        refreshAccount(); // 上一次提交可能已经到账
      }
      if (caught instanceof ApiError && caught.code === "redeem_disabled") {
        onClosed();
      }
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <form
      className="panel recharge-form redeem-form"
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <div className="recharge-choices redeem-entry">
        <div className="field">
          <label htmlFor="redeemCode">卡密</label>
          {/* 不用 WrapInput：它会改写粘贴进来的换行。用多行框，长卡密能完整看到 */}
          <textarea
            id="redeemCode"
            className="textarea redeem-input"
            rows={2}
            maxLength={2000}
            value={code}
            disabled={busy}
            autoComplete="off"
            autoCapitalize="off"
            autoCorrect="off"
            spellCheck={false}
            placeholder="粘贴卡密，例如 ABCDE-23456-…"
            onChange={(event) => setCode(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                event.preventDefault();
                if (!event.repeat) {
                  void submit(); // 按住不放只算一次，否则错的卡密会一直提交到被锁定。不用 form.requestSubmit：Safari 16 才有
                }
              }
            }}
          />
          <span className="field-hint">大小写、空格和短横线都没有关系，直接粘贴就行。</span>
        </div>
      </div>
      <div className="recharge-summary">
        <dl className="detail-list">
          <div><dt>兑换到</dt><dd>{user?.name}（{user?.email}）</dd></div>
        </dl>
        <button className="button primary" type="submit" disabled={busy || !code.trim()}>{busy ? "正在兑换…" : "兑换"}</button>
        {outcome?.kind === "done" ? (
          <div className="action-message success" role="status">
            <strong>兑换成功，到账 {outcome.result.credits} {creditUnit}</strong>
            <p>现在的余额是 {outcome.result.balance} {creditUnit}。<Link href="/credits">查看消费记录</Link></p>
          </div>
        ) : null}
        {outcome && outcome.kind !== "done" ? (
          <p className={`action-message ${outcome.kind === "failed" ? "error" : "info"}`} role={outcome.kind === "failed" ? "alert" : "status"}>{outcome.text}</p>
        ) : null}
        <p className="field-hint">兑换得到的{creditUnit}进入余额，不会过期。</p>
      </div>
      {description || host ? (
        <div className="recharge-choices redeem-more">
          {description ? <p className="redeem-description platform-text">{description}</p> : null}
          {purchaseUrl && host ? (
            <div className="redeem-shop">
              <a className="button" href={purchaseUrl} target="_blank" rel="noopener noreferrer">购买卡密</a>
              <span className="field-hint">在新窗口打开 {host}</span>
            </div>
          ) : null}
        </div>
      ) : null}
    </form>
  );
}
