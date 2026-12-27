// 自助充值：设置、下单、查看订单和异常记录。到账在 lib/recharge-settle.ts，向平台核对和线下处理在 lib/recharge-check.ts。
import { listAdminGrants, listSecurityAlerts } from "./admin-log";
import { assertActiveAdmin, assertSeasonedAdmin, confirmPassword } from "./admin-security";
import type { SessionActor } from "./auth";
import { CodedError } from "./coded-error";
import { appConfig } from "./config";
import { atomic, getCreditSettings, getDb, getPublicSiteSettings, getRechargeSettings, getUserById, nowIso, setAppSetting } from "./db";
import { epay } from "./epay";
import type { EpayPayment } from "./epay";
import { creditsForFen, formatFen, parseYuan } from "./money";
import { creditsPerYuan } from "./pricing";
import { adviseOnEvent, isCreditedTrade } from "./recharge-advice";
import {
  callbackUrls, isCurrentAccount, isRechargeOpen, missingRechargeSettings, normalizeGatewayUrl, rechargeWarnings, renderOrderTitle,
} from "./recharge-settings";
import type { RechargeSettings } from "./recharge-settings";
import type { UpdateRechargeSettingsInput } from "./recharge-schemas";
import {
  clip,
  countOrders,
  countSignatureFailures,
  countUnpaidOrders,
  createOrderNo,
  insertOrder,
  insertSettingChange,
  lastAccountChange,
  listEvents,
  listOrders,
  listSettingChanges,
  readEvent,
  readOrder,
  resolveEvent,
} from "./recharge-store";
import type { OrderFilter, RechargeEventRow, RechargeOrderRow, SettingChange } from "./recharge-store";
import type {
  AdminRechargeOrder,
  AdminRechargeSettings,
  RechargeEvent,
  RechargeEventCategory,
  RechargeOptions,
  RechargeOrder,
  RechargeSettingChange,
  RechargeStatus,
} from "./recharge-types";

const dayMs = 86_400_000;
export const orderTtlMinutes = 30;
/** 每个用户的下单上限 */
export const orderLimits = { perMinute: 5, perHour: 20, pending: 5 };

const ago = (milliseconds: number): string => new Date(Date.now() - milliseconds).toISOString();
const minutesFrom = (now: Date, minutes: number): string => new Date(now.getTime() + minutes * 60_000).toISOString();

function openSettings(): RechargeSettings {
  const settings = getRechargeSettings();
  if (!isRechargeOpen(settings, appConfig.appBaseUrl)) {
    throw new CodedError("充值未开启", 403, "recharge_disabled");
  }
  return settings;
}

// ---- 设置 ----

function settingWarnings(settings: RechargeSettings): { previousAccountOrders: number; recentSignatureFailures: number; warnings: string[] } {
  const database = getDb();
  const configured = settings.merchantId !== "" && settings.gatewayUrl !== "";
  const previousAccountOrders = configured ? countUnpaidOrders(database, ago(dayMs), settings) : 0;
  // 修改账户之前的失败已经处理过
  const changedAt = lastAccountChange(database) ?? "";
  const recentSignatureFailures = countSignatureFailures(database, changedAt > ago(dayMs) ? changedAt : ago(dayMs));
  return {
    previousAccountOrders,
    recentSignatureFailures,
    warnings: [
      ...rechargeWarnings(settings, appConfig.appBaseUrl),
      previousAccountOrders > 0
        ? `近 24 小时内有 ${previousAccountOrders} 笔未付款的订单属于更换前的收款账户。用户可能已经在原支付平台付款，本站收不到，请到原平台核对后在订单列表里处理`
        : "",
      recentSignatureFailures > 0
        ? `近 24 小时内有 ${recentSignatureFailures} 笔真实订单收到了验签失败的通知。请检查商户密钥是否填对；如果密钥无误，则可能是有人伪造通知`
        : "",
    ].filter(Boolean),
  };
}

export function getAdminRechargeSettings(extraWarnings: string[] = []): AdminRechargeSettings {
  const settings = getRechargeSettings();
  const urls = callbackUrls(appConfig.appBaseUrl);
  const { warnings, ...counts } = settingWarnings(settings);
  return {
    enabled: settings.enabled,
    gatewayUrl: settings.gatewayUrl,
    merchantId: settings.merchantId,
    merchantKeyConfigured: settings.merchantKey !== "",
    signType: settings.signType,
    methods: settings.methods,
    presets: settings.presetFen.map(formatFen),
    minAmount: formatFen(settings.minFen),
    maxAmount: formatFen(settings.maxFen),
    titleTemplate: settings.titleTemplate,
    creditsPerYuan,
    notifyUrl: urls?.notifyUrl ?? null,
    returnUrl: urls?.returnUrl ?? null,
    missing: missingRechargeSettings(settings, appConfig.appBaseUrl),
    warnings: [...extraWarnings, ...warnings],
    ...counts,
    recentAdmins: listAdminGrants(getDb(), ago(7 * dayMs)),
    securityAlerts: listSecurityAlerts(getDb(), ago(7 * dayMs)),
  };
}

const invalidSettings = (message: string): CodedError => new CodedError(message, 400, "invalid_settings");

/** 合并并校验提交的设置，不写入 */
function mergeSettings(current: RechargeSettings, input: UpdateRechargeSettingsInput): RechargeSettings {
  const gatewayUrl = input.gatewayUrl === undefined ? current.gatewayUrl : input.gatewayUrl === "" ? "" : normalizeGatewayUrl(input.gatewayUrl);
  if (gatewayUrl === null) {
    throw invalidSettings("网关地址必须是 http(s) 地址，不能带账号、参数或锚点，例如 https://pay.example.com");
  }
  // 查单会把密钥发给网关：否则改一下地址就能把只写不读的密钥套出来
  if (current.merchantKey && !input.merchantKey && gatewayUrl !== current.gatewayUrl) {
    throw invalidSettings("修改网关地址时需要重新填写商户密钥");
  }
  const next: RechargeSettings = {
    gatewayUrl,
    signType: input.signType ?? current.signType,
    enabled: input.enabled ?? current.enabled,
    merchantId: input.merchantId ?? current.merchantId,
    merchantKey: input.merchantKey || current.merchantKey,
    methods: input.methods ?? current.methods,
    presetFen: input.presets ?? current.presetFen,
    minFen: input.minAmount ?? current.minFen,
    maxFen: input.maxAmount ?? current.maxFen,
    titleTemplate: input.titleTemplate ?? current.titleTemplate,
  };
  if (next.minFen > next.maxFen) {
    throw invalidSettings("最小金额不能大于最大金额");
  }
  if (next.presetFen.some((fen) => fen < next.minFen || fen > next.maxFen)) {
    throw invalidSettings(`预设金额需要在 ${formatFen(next.minFen)} 到 ${formatFen(next.maxFen)} 元之间`);
  }
  const missing = missingRechargeSettings(next, appConfig.appBaseUrl);
  if (next.enabled && missing.length > 0) {
    throw invalidSettings(`开启充值前还需要填写：${missing.join("、")}`);
  }
  return next;
}

/** 修改前后的差别，用于留痕。密钥的值不能出现在这里 */
function settingChanges(current: RechargeSettings, next: RechargeSettings): SettingChange[] {
  const describe = (settings: RechargeSettings): Record<string, string> => ({
    enabled: settings.enabled ? "开启" : "关闭",
    gatewayUrl: settings.gatewayUrl,
    merchantId: settings.merchantId,
    signType: settings.signType,
    methods: settings.methods.map(({ enabled, label, type }) => `${label}(${type})${enabled ? "" : "：关闭"}`).join("、"),
    presets: settings.presetFen.map(formatFen).join("、"),
    minAmount: formatFen(settings.minFen),
    maxAmount: formatFen(settings.maxFen),
    titleTemplate: settings.titleTemplate,
  });
  const [from, to] = [describe(current), describe(next)];
  return [
    ...Object.keys(from).filter((field) => from[field] !== to[field]).map((field) => ({ field, before: from[field], after: to[field] })),
    ...(current.merchantKey !== next.merchantKey ? [{ field: "merchantKey", before: null, after: null }] : []),
  ];
}

const accountFields = ["gatewayUrl", "merchantId", "merchantKey"];

/**
 * 改收款账户，或者开启充值。单纯关闭是止损动作，任何时候都能做，不需要密码。
 * 只要提交了密钥就要确认，即使与现在的相同：否则可以根据“要不要密码”来猜密钥。
 */
const needsPassword = (changes: SettingChange[], next: RechargeSettings, input: UpdateRechargeSettingsInput): boolean =>
  Boolean(input.merchantKey) ||
  changes.some(({ field }) => accountFields.includes(field) || (field === "enabled" && next.enabled));

export async function updateRechargeSettings(session: SessionActor, input: UpdateRechargeSettingsInput): Promise<AdminRechargeSettings> {
  const before = getRechargeSettings();
  const planned = mergeSettings(before, input);
  if (needsPassword(settingChanges(before, planned), planned, input)) {
    assertSeasonedAdmin(session.id);
    await confirmPassword(session, input.currentPassword);
  }
  const warnings = atomic((database) => {
    const actor = assertActiveAdmin(session.id);
    const current = getRechargeSettings();
    const next = mergeSettings(current, input);
    const changes = settingChanges(current, next);
    if (changes.length === 0) {
      return [];
    }
    // 确认密码期间设置又变了：按确认时看到的内容处理，不能把没有确认过的修改带进去
    if (needsPassword(changes, next, input) && JSON.stringify(current) !== JSON.stringify(before)) {
      throw new CodedError("设置刚刚被其他人修改，请刷新后重试", 409, "settings_conflict");
    }
    const { merchantKey, ...saved } = next;
    setAppSetting("recharge_settings", JSON.stringify(saved));
    if (merchantKey !== current.merchantKey) {
      setAppSetting("recharge_merchant_key", merchantKey);
    }
    const changed = changes.map(({ field }) => field).filter((field) => accountFields.includes(field));
    insertSettingChange(database, {
      actor, accountChanged: changed.length > 0,
      sensitive: changed.length > 0 || changes.some(({ field }) => field === "enabled"), changes, now: nowIso(),
    });
    // 只换密钥时订单仍属于同一个账户，但平台那边如果没有同步，通知会验签失败
    const unpaid = changed.join() === "merchantKey" && current.merchantKey ? countUnpaidOrders(database, ago(dayMs)) : 0;
    return unpaid > 0 ? [`近 24 小时内有 ${unpaid} 笔订单还没有付款。请确认支付平台使用的也是新密钥，否则它们付款后无法自动到账`] : [];
  });
  return getAdminRechargeSettings(warnings);
}

export function listRechargeSettingChanges(filter: { onlySensitive: boolean; page: number; pageSize: number }): {
  changes: RechargeSettingChange[];
  total: number;
  page: number;
  pageSize: number;
} {
  return { ...listSettingChanges(getDb(), filter), page: filter.page, pageSize: filter.pageSize };
}

export function getRechargeOptions(): RechargeOptions {
  const settings = getRechargeSettings();
  if (!isRechargeOpen(settings, appConfig.appBaseUrl)) {
    return { enabled: false };
  }
  return {
    enabled: true,
    methods: settings.methods.filter((method) => method.enabled).map(({ label, type }) => ({ type, label })),
    presets: settings.presetFen.map((fen) => ({ amount: formatFen(fen), credits: creditsForFen(fen, creditsPerYuan) })),
    minAmount: formatFen(settings.minFen),
    maxAmount: formatFen(settings.maxFen),
    creditsPerYuan,
    expiresInMinutes: orderTtlMinutes,
  };
}

// ---- 下单与查看 ----

function orderStatus(order: RechargeOrderRow, now: string): RechargeStatus {
  return order.status === "paid" ? "paid" : order.voided_at ? "voided" : order.expires_at > now ? "pending" : "expired";
}

/** 由订单里保存的内容生成，因此同一笔订单每次得到的参数相同 */
function payUrl(order: RechargeOrderRow): string | null {
  const settings = getRechargeSettings();
  const urls = callbackUrls(appConfig.appBaseUrl);
  // 更换收款账户后不能再付旧订单：用户可能已经在原平台付过
  if (!urls || !isRechargeOpen(settings, appConfig.appBaseUrl) || !isCurrentAccount(order, settings)) {
    return null;
  }
  const payment: EpayPayment = { orderNo: order.order_no, payType: order.pay_type, title: order.title, money: formatFen(order.amount_fen), ...urls };
  return epay.payUrl(settings, payment);
}

function toOrder(order: RechargeOrderRow, now = nowIso()): Omit<RechargeOrder, "payUrl"> {
  return {
    orderNo: order.order_no,
    amount: formatFen(order.amount_fen),
    credits: order.credits,
    payType: order.pay_type,
    payTypeLabel: order.pay_type_label,
    status: orderStatus(order, now),
    tradeNo: order.trade_no,
    createdAt: order.created_at,
    expiresAt: order.expires_at,
    paidAt: order.paid_at,
  };
}

function toOrderWithPayUrl(order: RechargeOrderRow): RechargeOrder {
  const result = toOrder(order);
  return { ...result, payUrl: result.status === "pending" ? payUrl(order) : null };
}

export function createRechargeOrder(userId: string, input: { amount: string; payType: string }): RechargeOrder {
  const order = atomic((database) => {
    const settings = openSettings();
    const amountFen = parseYuan(input.amount);
    if (amountFen === null) {
      throw new CodedError("金额格式不正确，最多两位小数", 400, "invalid_amount");
    }
    if (amountFen < settings.minFen || amountFen > settings.maxFen) {
      throw new CodedError(`充值金额需要在 ${formatFen(settings.minFen)} 到 ${formatFen(settings.maxFen)} 元之间`, 400, "invalid_amount");
    }
    const method = settings.methods.find((item) => item.enabled && item.type === input.payType);
    if (!method) {
      throw new CodedError("该支付方式未开启", 400, "invalid_pay_type");
    }
    const credits = creditsForFen(amountFen, creditsPerYuan);
    if (credits <= 0) {
      throw new CodedError("充值金额过小", 400, "invalid_amount");
    }

    const now = new Date();
    if (
      countOrders(database, userId, { since: minutesFrom(now, -1) }) >= orderLimits.perMinute ||
      countOrders(database, userId, { since: minutesFrom(now, -60) }) >= orderLimits.perHour
    ) {
      throw new CodedError("下单过于频繁，请稍后再试", 429, "rate_limited");
    }
    if (countOrders(database, userId, { pendingAt: now.toISOString() }) >= orderLimits.pending) {
      throw new CodedError(`你有 ${orderLimits.pending} 笔订单还没有付款，请先完成付款，或等待它们过期`, 429, "too_many_pending");
    }

    const { creditUnit } = getCreditSettings();
    const orderNo = createOrderNo(now);
    insertOrder(database, {
      order_no: orderNo,
      user_id: userId,
      amount_fen: amountFen,
      credits,
      credits_per_yuan: creditsPerYuan,
      pay_type: method.type,
      pay_type_label: method.label,
      title: renderOrderTitle(settings.titleTemplate, {
        amount: formatFen(amountFen), credits: String(credits), unit: creditUnit, site: getPublicSiteSettings().siteTitle,
      }),
      merchant_id: settings.merchantId,
      gateway_url: settings.gatewayUrl,
      created_at: now.toISOString(),
      expires_at: minutesFrom(now, orderTtlMinutes),
    });
    return readOrder(database, orderNo) as RechargeOrderRow;
  });
  return toOrderWithPayUrl(order);
}

/** 关闭充值后，已经下过单的用户仍可查看和核对自己的订单；其他人只得到“未开启” */
function assertReadable(userId: string): void {
  if (countOrders(getDb(), userId) === 0) {
    openSettings();
  }
}

/** 订单不存在和属于别人时的结果相同 */
export function readOwnOrder(userId: string, orderNo: string): RechargeOrderRow {
  assertReadable(userId);
  const order = readOrder(getDb(), orderNo);
  if (!order || order.user_id !== userId) {
    throw new CodedError("订单不存在", 404, "order_not_found");
  }
  return order;
}

export function getOwnOrder(userId: string, orderNo: string): RechargeOrder {
  return toOrderWithPayUrl(readOwnOrder(userId, orderNo));
}

export function listOwnOrders(userId: string, page: number, pageSize: number) {
  assertReadable(userId);
  const now = nowIso();
  const { orders, total } = listOrders(getDb(), { userId, now, page, pageSize });
  return { orders: orders.map((order): RechargeOrder => ({ ...toOrder(order, now), payUrl: null })), total, page, pageSize };
}

/** 平台未确认：已经到账，但平台没有查单确认过收到了钱 */
const isUnconfirmed = (order: RechargeOrderRow): boolean => order.status === "paid" && order.confirmed_at === null;

export function toAdminOrder(order: RechargeOrderRow & { user_name?: string | null; user_email?: string | null }, now = nowIso()): AdminRechargeOrder {
  return {
    ...toOrder(order, now),
    userId: order.user_id,
    userName: order.user_name ?? null,
    userEmail: order.user_email ?? null,
    merchantId: order.merchant_id,
    gatewayUrl: order.gateway_url,
    previousAccount: !isCurrentAccount(order, getRechargeSettings()),
    paidVia: order.paid_via,
    unconfirmed: isUnconfirmed(order),
    unconfirmedReason:
      !isUnconfirmed(order)
        ? null
        : order.unconfirmed_reason ?? [order.manual_reason, order.manual_platform_reply && `平台答复：“${order.manual_platform_reply}”`].filter(Boolean).join("，"),
    manual:
      order.manual_trade_no === null
        ? null
        : {
            tradeNo: order.manual_trade_no,
            note: order.manual_note ?? "",
            unverified: order.confirmed_at === null,
            reason: order.manual_reason ?? "",
            platformReply: order.manual_platform_reply ?? "",
            actorId: order.manual_actor_id ?? "",
            actorName: order.manual_actor_name ?? "",
            actorEmail: order.manual_actor_email ?? "",
          },
    voided:
      order.voided_at === null
        ? null
        : {
            at: order.voided_at,
            reason: order.void_reason ?? "",
            actorId: order.void_actor_id ?? "",
            actorName: order.void_actor_name ?? "",
            actorEmail: order.void_actor_email ?? "",
          },
    review:
      order.review_result === null
        ? null
        : {
            result: order.review_result,
            note: order.review_note ?? "",
            at: order.reviewed_at ?? "",
            actorId: order.reviewer_id ?? "",
            actorName: order.reviewer_name ?? "",
            actorEmail: order.reviewer_email ?? "",
          },
  };
}

export function listAdminOrders({ account, ...filter }: Omit<OrderFilter, "now" | "exceptAccount"> & { account: "previous" | null }) {
  const now = nowIso();
  const { orders, paid, total } = listOrders(getDb(), { ...filter, now, exceptAccount: account === "previous" ? getRechargeSettings() : null });
  return {
    orders: orders.map((order) => toAdminOrder(order, now)),
    total,
    page: filter.page,
    pageSize: filter.pageSize,
    /** 当前筛选条件下已到账的合计 */
    paid: { count: paid.count, amount: formatFen(paid.amountFen), credits: paid.credits },
  };
}

function toEvent(event: RechargeEventRow): RechargeEvent {
  const order = readOrder(getDb(), event.order_no);
  return {
      id: event.id,
      category: event.category,
      reason: event.reason,
      source: event.source,
      verified: event.verified === 1,
      userId: event.user_id,
      userName: event.user_name,
      userEmail: event.user_email,
      orderNo: event.order_no,
      tradeNo: event.trade_no,
      amount: event.amount,
      merchantId: event.merchant_id,
      tradeStatus: event.trade_status,
      relatedOrderNo: event.related_order_no,
      otherTradeNo: event.other_trade_no,
      detail: event.detail,
      order: order && {
        status: orderStatus(order, nowIso()),
        unconfirmed: isUnconfirmed(order),
        tradeNo: order.trade_no,
        isCredited: isCreditedTrade(event, order),
      },
      advice: event.category === "action" && event.resolved_at === null ? adviseOnEvent(event, order) : null,
      count: event.count,
      firstSeenAt: event.first_seen_at,
      lastSeenAt: event.last_seen_at,
      resolved:
        event.resolved_at === null
          ? null
          : {
              at: event.resolved_at,
              note: event.resolve_note ?? "",
              actorId: event.resolver_id ?? "",
              actorName: event.resolver_name ?? "",
              actorEmail: event.resolver_email ?? "",
            },
  };
}

export function listAdminEvents(filter: { category: RechargeEventCategory | null; status: "open" | "resolved" | null; page: number; pageSize: number }) {
  const { actionTotal, events, total } = listEvents(getDb(), filter);
  return {
    events: events.map(toEvent),
    total,
    /** 还没处理的、需要处理的总数，与筛选无关，可用于角标 */
    actionTotal,
    page: filter.page,
    pageSize: filter.pageSize,
  };
}

/** 标记为已处理。重复标记时保留第一次的处理人和备注 */
export function resolveRechargeEvent(adminId: string, id: string, note: string): RechargeEvent {
  const event = atomic((database) => {
    const actor = getUserById(adminId);
    resolveEvent(database, id, { actor: { id: adminId, name: actor?.name ?? "", email: actor?.email ?? "" }, note: clip(note, 200), now: nowIso() });
    return readEvent(database, id);
  });
  if (!event) {
    throw new CodedError("记录不存在", 404, "event_not_found");
  }
  return toEvent(event);
}
