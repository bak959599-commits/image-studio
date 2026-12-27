// 充值接口的请求和响应，前后端共用。金额都是两位小数的“元”字符串。

import type { AdminGrant, SecurityAlert } from "./admin-log";

/** expired 只表示超过了付款时间；之后平台确认付款仍会到账并变为 paid。voided 由管理员作废，之后付款也不会到账 */
export const rechargeStatuses = ["pending", "paid", "expired", "voided"] as const;
export type RechargeStatus = (typeof rechargeStatuses)[number];

export interface RechargeMethod {
  /** 平台的支付方式代码，例如 alipay、wxpay、qqpay */
  type: string;
  label: string;
}

export type RechargeOptions =
  | { enabled: false }
  | {
      enabled: true;
      methods: RechargeMethod[];
      presets: Array<{ amount: string; credits: number }>;
      minAmount: string;
      maxAmount: string;
      creditsPerYuan: number;
      /** 下单后多少分钟内付款 */
      expiresInMinutes: number;
    };

export interface RechargeOrder {
  orderNo: string;
  amount: string;
  credits: number;
  payType: string;
  payTypeLabel: string;
  status: RechargeStatus;
  /** 支付平台给出的交易号，来自签名有效的通知或查单，付款后才有 */
  tradeNo: string | null;
  createdAt: string;
  expiresAt: string;
  paidAt: string | null;
  /** 仍可付款时的跳转地址；只在下单和查看单个订单时返回 */
  payUrl: string | null;
}

/**
 * paid: 已到账；unpaid: 平台没有收到付款；throttled: 查询过于频繁，稍后再试；
 * unavailable: 没有得到平台的可信答复；mismatch: 平台确认了付款，但与订单不符；
 * merchant_changed: 订单属于更换前的收款账户，本站无法确认是否付款；too_old: 订单太早，只能由管理员核对；
 * abnormal: 平台显示已退款、已冻结、预授权或无法识别的状态，或显示已付款却没有给出金额；voided: 订单已被管理员作废。
 * mismatch 及之后的都需要管理员处理，不能理解为“没付款”。
 */
export type RechargeCheckResult = "paid" | "unpaid" | "throttled" | "unavailable" | "mismatch" | "merchant_changed" | "too_old" | "abnormal" | "voided";

export const rechargeSources = ["notify", "return", "query", "admin", "manual"] as const;
/** 到账由什么触发：异步通知、付款后跳回、用户查询、管理员重新核对、管理员线下核实 */
export type RechargeSource = (typeof rechargeSources)[number];

export const rechargeReviewResults = ["received", "reclaimed"] as const;
/** received：已在支付平台后台核实，钱确实收到了；reclaimed：没有收到钱或已经退款，积分已经扣回 */
export type RechargeReviewResult = (typeof rechargeReviewResults)[number];

/** 管理员对已到账订单的人工核实结论。只作记录：不加减积分，也不会去掉“平台未确认”的标记 */
export interface RechargeReview {
  result: RechargeReviewResult;
  note: string;
  at: string;
  actorId: string;
  actorName: string;
  actorEmail: string;
}

export interface AdminRechargeOrder extends Omit<RechargeOrder, "payUrl"> {
  /**
   * 平台未确认：已经到账，但没有向支付平台查单确认过。包括管理员担保入账的，以及查不到单时只凭通知的签名入账的。
   * 平台之后确认付款（例如管理员“重新核对”）时变为 false。
   */
  unconfirmed: boolean;
  /** 当时为什么没有得到确认，包括平台的原话；unconfirmed 为 false 时是 null */
  unconfirmedReason: string | null;
  userId: string;
  /** 用户已删除时为 null */
  userName: string | null;
  userEmail: string | null;
  /** 下单时的收款账户 */
  merchantId: string;
  gatewayUrl: string;
  /** 不是当前的收款账户；未付款时要到原支付平台核对 */
  previousAccount: boolean;
  paidVia: RechargeSource | null;
  /** 没有经过支付平台核对、由管理员担保的入账，只有 paidVia 为 manual 时才有 */
  manual: {
    /** 管理员填的，与平台给出的 tradeNo 可能不同 */
    tradeNo: string;
    note: string;
    /** 与订单的 unconfirmed 相同 */
    unverified: boolean;
    /** 当时为什么不能自动确认，以及平台的原话（没有答复时为空） */
    reason: string;
    platformReply: string;
    actorId: string;
    actorName: string;
    actorEmail: string;
  } | null;
  /** 作废记录，只有 status 为 voided 时才有 */
  voided: { at: string; reason: string; actorId: string; actorName: string; actorEmail: string } | null;
  /** 还没有人工核实过时为 null */
  review: RechargeReview | null;
}

export const adminOrderStatuses = [...rechargeStatuses, "unpaid", "unconfirmed", "unreviewed"] as const;
/**
 * unpaid 包括待付款和已过期，不包括已作废；unconfirmed 是已到账但平台未确认的，paid 也包括它们；
 * unreviewed 是其中管理员也还没有核实过的，即待办
 */
export type AdminOrderStatus = (typeof adminOrderStatuses)[number];

/** 需要管理员处理：可能有人付了钱却没有到账，或多付了钱 */
export const rechargeActionReasons = [
  "amount_mismatch",
  "duplicate_payment",
  "trade_no_reused",
  "manual_trade_mismatch",
  "voided_payment",
  "platform_denied",
  "reclaimed_payment",
  "user_missing",
  "order_not_found",
  "merchant_mismatch",
  "merchant_changed",
  "order_bad_signature",
] as const;
/** 仅供参考 */
export const rechargeInfoReasons = ["not_success", "bad_signature", "unrecognized_body"] as const;
export type RechargeEventReason = (typeof rechargeActionReasons)[number] | (typeof rechargeInfoReasons)[number];

export const rechargeEventCategories = ["action", "info"] as const;
export type RechargeEventCategory = (typeof rechargeEventCategories)[number];

/** 订单号、交易号、金额等字段来自请求，界面只能当纯文本显示 */
export interface RechargeEvent {
  id: string;
  category: RechargeEventCategory;
  reason: RechargeEventReason;
  source: RechargeSource;
  /**
   * 用当前商户密钥签名，且带有只有平台才会填写的状态或交易号，因此可以相信来自平台。
   * false 时以下内容可能是任何人伪造的，不能据此认定用户付过款。
   */
  verified: boolean;
  /** 订单在本站存在时才有 */
  userId: string | null;
  userName: string | null;
  userEmail: string | null;
  orderNo: string;
  tradeNo: string;
  amount: string;
  merchantId: string;
  tradeStatus: string;
  /** trade_no_reused：使用了同一个交易号的另一笔订单 */
  relatedOrderNo: string | null;
  /** duplicate_payment、manual_trade_mismatch：记录产生时订单上的另一个交易号。订单现在的交易号可能已经不同。其余为 null */
  otherTradeNo: string | null;
  /** platform_denied：平台查单时的答复；manual_trade_mismatch：另一个交易号的来历；unrecognized_body：请求体的格式和长度。其余为 null */
  detail: string | null;
  /**
   * 这笔订单现在的情况，本站没有这笔订单时为 null。isCredited 表示记录里的交易号是不是到账的那一笔；
   * 还没有到账，或无法比较（例如担保入账时填的是支付宝的编号）时为 null
   */
  order: { status: RechargeStatus; unconfirmed: boolean; tradeNo: string | null; isCredited: boolean | null } | null;
  /** 建议的处理办法，已经结合订单现在的状态，直接显示即可。仅供参考的、已处理的记录为 null */
  advice: string | null;
  /** 相同的通知合并计数，每分钟最多加一 */
  count: number;
  firstSeenAt: string;
  lastSeenAt: string;
  /** 已处理时才有 */
  resolved: { at: string; note: string; actorId: string; actorName: string; actorEmail: string } | null;
}

export interface AdminRechargeSettings {
  enabled: boolean;
  gatewayUrl: string;
  merchantId: string;
  /** 密钥只写不读 */
  merchantKeyConfigured: boolean;
  signType: "MD5";
  methods: Array<RechargeMethod & { enabled: boolean }>;
  presets: string[];
  minAmount: string;
  maxAmount: string;
  titleTemplate: string;
  creditsPerYuan: number;
  /** 由站点地址生成，供管理员核对；站点地址没有配置时为 null */
  notifyUrl: string | null;
  returnUrl: string | null;
  /** 开启前还缺什么；为空时可以开启 */
  missing: string[];
  /** 可以使用，但建议处理 */
  warnings: string[];
  /** 近 24 小时内创建、属于更换前收款账户的未付款订单数 */
  previousAccountOrders: number;
  /** 上次修改收款账户之后、近 24 小时内，有多少笔真实订单收到了验签失败的通知 */
  recentSignatureFailures: number;
  /** 近 7 天内新增、被提升或重新启用的管理员，不是你操作的请尽快处理 */
  recentAdmins: AdminGrant[];
  /** 近 7 天内可能有人在猜管理员密码的记录 */
  securityAlerts: SecurityAlert[];
}

export interface RechargeSettingChange {
  id: string;
  changedAt: string;
  actorId: string;
  actorName: string;
  actorEmail: string;
  /** 商户密钥只记录“已修改”，before 和 after 都是 null */
  changes: Array<{ field: string; before: string | null; after: string | null }>;
}
