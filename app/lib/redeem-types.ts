// 卡密兑换接口的请求和响应，前后端共用。

/** used：次数用完；disabled：管理员停用，还可以启用；voided：作废，永久不能恢复；expired：过了有效期 */
export const redeemCodeStatuses = ["active", "used", "disabled", "voided", "expired"] as const;
export type RedeemCodeStatus = (typeof redeemCodeStatuses)[number];

/** generated：后台生成；manual：手动添加；api：通过接口密钥生成 */
export const redeemSources = ["generated", "manual", "api"] as const;
export type RedeemSource = (typeof redeemSources)[number];

/** 用户能看到的 */
export type RedeemOptions = { enabled: false } | { enabled: true; purchaseUrl: string | null; description: string };

export interface RedeemResult {
  credits: number;
  /** 兑换之后的余额 */
  balance: number;
  /** 只有部分字符 */
  code: string;
  redeemedAt: string;
}

export interface AdminRedeemCode {
  id: string;
  /** 完整的卡密，按分组的写法 */
  code: string;
  batchId: string;
  source: RedeemSource;
  /** 通过接口生成时是哪个密钥，否则为 null */
  keyId: string | null;
  /** 批次的备注 */
  note: string;
  credits: number;
  maxUses: number;
  usedCount: number;
  status: RedeemCodeStatus;
  expiresAt: string | null;
  disabledAt: string | null;
  /** single 单独停用，batch 随批次，key 随接口密钥；没有停用为 null。按较大的范围启用时，不恢复按较小的范围停用的 */
  disabledScope: "single" | "batch" | "key" | null;
  voidedAt: string | null;
  /** 停用或作废的原因 */
  disableReason: string | null;
  /** 最近一次把完整的卡密交出去的时间：导出或复制、接口发给发卡平台、手动添加。还没有交出去过为 null */
  exportedAt: string | null;
  createdAt: string;
  /** 创建人的名字，或接口密钥的名字 */
  createdBy: string;
  /** 最近一次兑换，没有兑换过为 null */
  lastRedemption: RedeemRecord | null;
}

export interface RedeemRecord {
  userId: string;
  /** 用户已删除时为 null */
  userName: string | null;
  userEmail: string | null;
  credits: number;
  redeemedAt: string;
}

/** 一张卡密被停用、启用、作废或删除的一次记录 */
export interface RedeemHistory {
  action: "disabled" | "enabled" | "voided" | "deleted";
  at: string;
  /** 管理员或接口密钥的名字 */
  actorName: string;
  actorEmail: string | null;
  /** 部分字符和当时填写的原因 */
  detail: string;
  logId: string;
  batchId: string;
  credits: number;
  /** 操作之前的状态，以及当时停用或作废的原因 */
  previousStatus: RedeemCodeStatus;
  previousReason: string | null;
}

/** 一条操作记录涉及的一张卡密 */
export interface RedeemLogCode {
  code: string;
  batchId: string;
  credits: number;
  previousStatus: RedeemCodeStatus;
  previousReason: string | null;
}

/** 当前筛选条件下的合计 */
export interface RedeemTotals {
  codes: number;
  /** 全部兑换完一共多少积分（积分 × 可兑换次数） */
  credits: number;
  /** 兑换过的卡密张数，以及兑换掉的积分 */
  redeemedCodes: number;
  redeemedCredits: number;
}

export interface RedeemBatch {
  id: string;
  source: RedeemSource;
  note: string;
  /** 每张的积分；手动添加而各不相同时为 null */
  credits: number | null;
  maxUses: number;
  expiresAt: string | null;
  createdAt: string;
  createdBy: string;
  createdByEmail: string | null;
  /** 通过接口生成时：哪个密钥，以及调用方传来的去重标识 */
  keyId: string | null;
  requestId: string | null;
  /** 创建时的张数和积分。之后删除了一些也不变 */
  quantity: number;
  totalCredits: number;
  /** 现在的合计 */
  current: RedeemTotals;
}

export interface AdminRedeemSettings {
  enabled: boolean;
  /** 发卡网店铺的地址 */
  purchaseUrl: string;
  description: string;
  /** 一次最多生成或添加多少张 */
  maxQuantity: number;
  /** 一张最多多少积分 */
  maxCreditsPerCode: number;
  /** 近 24 小时内值得留意的情况，没有时为空 */
  alerts: RedeemAlert[];
}

/**
 * guessing：一小时内兑换失败很多次，可能有人在猜卡密；key_limit：接口密钥达到上限而被拒绝；key_ip：接口密钥从不允许的地址调用；
 * key_unknown：有人用不存在或错误的密钥调用开放接口；key_replay：去重标识对不上或过期，可能有人在用泄露的密钥试探以前的订单；
 * key_created：近 7 天新建的密钥，确认是不是自己人建的
 */
export interface RedeemAlert {
  kind: "guessing" | "key_limit" | "key_ip" | "key_unknown" | "key_replay" | "key_created";
  /** 接口密钥的名字，其他情况为 null */
  keyName: string | null;
  /** key_created：谁创建的（邮箱），其他情况为 null */
  createdBy: string | null;
  count: number;
  /** 最近一次 */
  at: string;
}

export const redeemLogActions = [
  "generated", "added", "issued", "exported", "disabled", "enabled", "deleted", "voided", "settings", "key_created", "key_changed", "key_deleted", "guessing",
] as const;
export type RedeemLogAction = (typeof redeemLogActions)[number];

export interface RedeemLog {
  id: string;
  action: RedeemLogAction;
  /** 管理员或接口密钥的名字 */
  actorName: string;
  actorEmail: string | null;
  batchId: string | null;
  keyId: string | null;
  quantity: number | null;
  credits: number | null;
  detail: string;
  createdAt: string;
}

export interface RedeemKey {
  /** 密钥开头可以公开的部分，用来分辨是哪一个 */
  id: string;
  name: string;
  enabled: boolean;
  /** 创建它的管理员已不是可用的管理员时，密钥也不能用 */
  creatorActive: boolean;
  /** 为空表示不限来源 */
  allowedIps: string[];
  /** 任意 24 小时内最多发多少积分 */
  dailyCredits: number;
  /** 一次调用最多发多少积分 */
  maxCreditsPerCall: number;
  issuedLast24h: { credits: number; codes: number };
  issuedTotal: { credits: number; codes: number };
  /** 近 24 小时的调用次数，以及其中被拒绝的 */
  callsLast24h: { total: number; refused: number };
  lastUsedAt: string | null;
  lastUsedIp: string | null;
  createdAt: string;
  createdBy: string;
  createdByEmail: string;
}

export interface RedeemCall {
  id: string;
  keyId: string | null;
  keyName: string | null;
  /** 生成、重取或作废的是哪个批次 */
  batchId: string | null;
  /** replay：用同一个去重标识再次取回 */
  action: "issue" | "replay" | "query" | "void";
  /** HTTP 状态码 */
  status: number;
  /** 错误代码，成功时为 null */
  error: string | null;
  quantity: number | null;
  credits: number | null;
  ip: string;
  createdAt: string;
}

/** 手动添加时有问题的行 */
export interface RedeemLineProblem {
  line: number;
  kind: "format" | "credits" | "repeated" | "exists" | RedeemConfirmKind;
  message: string;
}

/** 管理员确认之后仍然可以添加的：weak 容易被猜到；unclear 末尾像是积分；reused 单独停用过、后来被删除的。其他问题必须改 */
export const redeemConfirmKinds = ["reused", "unclear", "weak"] as const;
export type RedeemConfirmKind = (typeof redeemConfirmKinds)[number];
