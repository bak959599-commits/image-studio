// 线下核实入账的两步。第一步只提交两个编号，由支付平台确认；平台没有确认时，管理员看过它的答复，才能自己担保。
// 不依赖界面，便于测试。

export interface ConfirmForm {
  /** 支付平台的系统订单号 */
  tradeNo: string;
  /** 付款记录上的商户订单号，由管理员抄过来，永远不预填 */
  merchantOrderNo: string;
  note: string;
  step: "query" | "vouch";
  /** “我已在支付平台后台核实” */
  verified: boolean;
  password: string;
  /** 平台的答复，或不能入账的原因：要完整显示 */
  answer: string;
  /** 密码不对、太频繁、网络中断等，与平台的答复无关 */
  problem: string;
  /** 没有收到结果，可能已经入账：要先看订单现在的状态，不能接着提交 */
  uncertain: boolean;
}

export const emptyConfirm: ConfirmForm = { tradeNo: "", merchantOrderNo: "", note: "", step: "query", verified: false, password: "", answer: "", problem: "", uncertain: false };

/** 改了任何一个编号，平台之前的答复就不再适用，重新从第一步开始 */
export function editNumber(form: ConfirmForm, change: Partial<Pick<ConfirmForm, "tradeNo" | "merchantOrderNo">>): ConfirmForm {
  return { ...form, ...change, step: "query", verified: false, password: "", answer: form.step === "vouch" ? "" : form.answer, problem: "" };
}

export function canSubmit({ merchantOrderNo, password, step, tradeNo, uncertain, verified }: ConfirmForm): boolean {
  return !uncertain && tradeNo.trim() !== "" && merchantOrderNo.trim() !== "" && (step === "query" || (verified && password !== ""));
}

export function confirmBody({ merchantOrderNo, note, password, step, tradeNo }: ConfirmForm): Record<string, unknown> {
  return {
    tradeNo: tradeNo.trim(),
    merchantOrderNo: merchantOrderNo.trim(),
    note: note.trim(),
    ...(step === "vouch" ? { verifiedOnPlatform: true, currentPassword: password } : {}),
  };
}

/** 服务器明确拒绝之后，或不知道入账了没有（uncertain）。code 和 status 来自接口 */
export function afterFailure(form: ConfirmForm, { code, status, text, uncertain = false }: { code: string | null; status: number; text: string; uncertain?: boolean }): ConfirmForm {
  if (uncertain) {
    return { ...form, uncertain: true, answer: "", problem: text }; // 不能退回第一步，也不能留着平台之前“还没有入账”的答复：看起来像是没有入账
  }
  if (code === "cannot_verify") {
    // 第二次提交也可能回到这里：平台的答复变了，要重新看过再勾选
    return { ...form, step: "vouch", verified: false, password: "", answer: text, problem: "" };
  }
  if (code === "password_incorrect" || code === "password_required") {
    return { ...form, password: "", problem: text };
  }
  if (status === 429) {
    return { ...form, problem: text };
  }
  return { ...form, step: "query", verified: false, password: "", answer: text, problem: "" };
}
