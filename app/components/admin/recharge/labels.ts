import type { AdminRechargeOrder, RechargeCheckResult, RechargeEventReason, RechargeReviewResult, RechargeSource } from "@/lib/recharge-types";

export const sourceLabels: Record<RechargeSource, string> = {
  notify: "平台通知",
  return: "付款后跳回",
  query: "用户核对",
  admin: "管理员核对",
  manual: "管理员担保",
};

export const reviewLabels: Record<RechargeReviewResult, string> = { received: "已核实收款", reclaimed: "已扣回" };

/** 平台现在的答复。它和订单状态是两回事：平台后来退了款，订单仍是已到账 */
export const checkLabels: Record<RechargeCheckResult, string> = {
  paid: "支付平台确认已付款",
  unpaid: "支付平台说没有收到付款",
  throttled: "核对得太频繁",
  unavailable: "没有得到支付平台的明确答复",
  mismatch: "已付款，但与订单不符",
  merchant_changed: "订单属于更换前的收款账户",
  too_old: "订单太早，不能自动核对",
  abnormal: "支付平台显示的状态不正常",
  voided: "订单已作废",
};

/** 只用来起标题；怎么处理以接口给的 advice 为准，不要在这里写 */
export const eventTitles: Record<RechargeEventReason, string> = {
  amount_mismatch: "付款金额与订单不符",
  duplicate_payment: "可能付了两次",
  trade_no_reused: "同一个交易号用在了两笔订单上",
  manual_trade_mismatch: "同一笔订单有两个交易号",
  voided_payment: "已作废的订单收到付款通知",
  platform_denied: "支付平台否认了这次付款",
  reclaimed_payment: "扣回之后平台又确认收到付款",
  user_missing: "付款的用户已删除",
  order_not_found: "本站没有这笔订单",
  merchant_mismatch: "商户号不符",
  merchant_changed: "更换收款账户之前的订单",
  order_bad_signature: "订单通知的签名不对",
  not_success: "通知里的状态不是付款成功",
  bad_signature: "与任何订单无关的伪造通知",
  unrecognized_body: "无法识别的通知内容",
};

export const settingLabels: Record<string, string> = {
  enabled: "自助充值",
  gatewayUrl: "网关地址",
  merchantId: "商户号",
  merchantKey: "商户密钥",
  signType: "签名方式",
  methods: "支付方式",
  presets: "预设金额",
  minAmount: "最小金额",
  maxAmount: "最大金额",
  titleTemplate: "订单标题",
};

export const orderUser = ({ userEmail, userName }: Pick<AdminRechargeOrder, "userName" | "userEmail">): string =>
  userName === null ? "已删除的用户" : `${userName}（${userEmail}）`;
