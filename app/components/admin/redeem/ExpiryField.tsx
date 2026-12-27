"use client";

import { useId } from "react";
import { expiryChoices } from "./forms";

/** 有效期：常用的几种，或指定当地时间 */
export function ExpiryField({ choice, custom, disabled, onChange }: { choice: string; custom: string; disabled: boolean; onChange: (choice: string, custom: string) => void }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>有效期</label>
      <select id={id} className="select" value={choice} disabled={disabled} onChange={(event) => onChange(event.target.value, custom)}>
        {expiryChoices.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
      </select>
      {choice === "custom" ? <input className="input" type="datetime-local" aria-label="有效期到" value={custom} disabled={disabled} onChange={(event) => onChange(choice, event.target.value)} /> : null}
    </div>
  );
}
