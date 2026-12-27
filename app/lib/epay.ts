// 易支付（彩虹易支付及兼容平台）协议：签名、跳转地址、通知解析和查单。
// 这里只处理协议，不读数据库，也不判断订单是否应该入账，见 lib/recharge.ts。
import crypto from "node:crypto";
import { isIPv4 } from "node:net";

export const epaySignTypes = ["MD5"] as const;
export type EpaySignType = (typeof epaySignTypes)[number];

export interface EpayAccount {
  /** 不含结尾斜杠，例如 https://pay.example.com */
  gatewayUrl: string;
  merchantId: string;
  merchantKey: string;
  signType: EpaySignType;
}

export interface EpayPayment {
  orderNo: string;
  payType: string;
  title: string;
  /** 两位小数的元 */
  money: string;
  notifyUrl: string;
  returnUrl: string;
}

/** 验签通过的通知。字段来自平台，是否入账还要核对商户号、状态、订单和金额 */
export interface EpayNotice {
  merchantId: string;
  orderNo: string;
  tradeNo: string;
  money: string;
  tradeStatus: string;
}

/** reason 是本站的说明；reply 是平台的原话，已截短并去除密钥。两者都只给管理员看，界面只能当纯文本显示 */
interface EpayAnswer {
  reason: string;
  reply: string;
}

export type EpayQueryResult =
  /** exact 为 true 表示答复的就是所问的那笔交易。不支持按交易号查询的平台会返回这笔订单的另一条记录 */
  | { state: "paid"; merchantId: string | null; orderNo: string; tradeNo: string; money: string; exact: boolean }
  /** found 为 false 表示平台说没有这笔订单。tradeNo 是答复的那条记录的交易号，平台没有给出时为空 */
  | ({ state: "unpaid"; found: boolean; tradeNo: string } & EpayAnswer)
  /** 平台有这笔订单，但既不是未付款也不能算已付款。refused 为 true 时是已退款、已冻结或预授权；否则是认不出的状态，或没有给出金额 */
  | ({ state: "abnormal"; refused: boolean; tradeNo: string } & EpayAnswer)
  /** 只在按交易号查询时出现：交易号属于另一笔订单 */
  | ({ state: "other_order" } & EpayAnswer)
  /**
   * 没有得到可以识别的答复，不能当成没付款。cause 说明是哪一种：
   * unreachable 没有问到（不能查单、超时、HTTP 错误、不是 JSON）；unrecognized 平台答复了，但措辞认不出，例如“商户密钥错误”“订单未支付”；
   * other_record 平台忽略了交易号，返回的是这笔订单的另一条记录。
   */
  | ({ state: "unavailable"; cause: "unreachable" | "unrecognized" | "other_record" } & EpayAnswer);

/** 新的签名方式（例如 V2 的 RSA）实现同样的三个操作即可接入 */
interface EpayProtocol {
  payUrl(account: EpayAccount, payment: EpayPayment): string;
  readNotice(account: EpayAccount, params: URLSearchParams): EpayNotice | null;
  /** 给出 tradeNo 时查询这一笔交易，并核对它属于这笔订单 */
  query(account: EpayAccount, orderNo: string, tradeNo?: string, timeoutMs?: number): Promise<EpayQueryResult>;
}

export const paidTradeStatus = "TRADE_SUCCESS";
const queryTimeoutMs = 8_000;
const maxResponseBytes = 64 * 1024;

/**
 * 待签名字符串：去掉 sign、sign_type 和空值，按参数名的 ASCII 升序拼成 a=1&b=2，值不做 URL 编码。
 * 名称或值里出现分隔符时，同一个字符串可以对应不同的参数，签名没有意义，返回 null。
 */
export function signContent(params: Iterable<[string, string]>): string | null {
  const signed = [...params].filter(([name, value]) => name !== "sign" && name !== "sign_type" && value !== "");
  if (signed.some(([name, value]) => /[&=]/.test(name) || value.includes("&"))) {
    return null;
  }
  return signed
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, value]) => `${name}=${value}`)
    .join("&");
}

export function md5Sign(params: Iterable<[string, string]>, key: string): string {
  const content = signContent(params);
  if (content === null || key === "") {
    throw new Error("支付参数无法签名");
  }
  return crypto.createHash("md5").update(content + key, "utf8").digest("hex");
}

export function md5Verify(params: URLSearchParams, key: string): boolean {
  const entries = [...params];
  const sign = params.get("sign")?.toLowerCase() ?? "";
  const signType = params.get("sign_type");
  // 同名参数取哪一个没有约定，一律拒绝；没有设置密钥时任何人都能算出签名
  const repeated = new Set(entries.map(([name]) => name)).size !== entries.length;
  if (key === "" || repeated || !/^[0-9a-f]{32}$/.test(sign) || (signType && signType.toUpperCase() !== "MD5")) {
    return false;
  }
  const content = signContent(entries);
  if (content === null) {
    return false;
  }
  const expected = crypto.createHash("md5").update(content + key, "utf8").digest();
  return crypto.timingSafeEqual(expected, Buffer.from(sign, "hex"));
}

/** 查单要把密钥放在 URL 里：不经过公网的地址才允许用明文 http。没有填写地址时也不能查 */
export function canQueryGateway(gatewayUrl: string): boolean {
  if (!URL.canParse(gatewayUrl)) {
    return false;
  }
  const { hostname, protocol } = new URL(gatewayUrl);
  return (
    protocol === "https:" ||
    hostname === "[::1]" ||
    (!hostname.startsWith("[") && !hostname.includes(".")) || // localhost、容器名
    (isIPv4(hostname) && /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(hostname)) ||
    /\.(localhost|local|internal|test)$/.test(hostname)
  );
}

async function readText(response: Response): Promise<string> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) {
      break;
    }
    total += value.byteLength;
    if (total > maxResponseBytes) {
      await reader.cancel().catch(() => undefined);
      throw new Error("响应过大");
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const textOf = (value: unknown): string => (typeof value === "string" || typeof value === "number" ? String(value) : "");
/** 过长的数字型交易号在解析 JSON 时已经失去精度，不能使用；之后由通知补上 */
const tradeNoOf = (value: unknown): string => (typeof value === "number" && !Number.isSafeInteger(value) ? "" : textOf(value));

/** 彩虹易支付的订单状态：0 未支付、1 已支付。以下几种都不能入账 */
const refusedStatuses: Record<string, string> = { "2": "已退款", "3": "已冻结", "4": "只有预授权，还没有收款" };

async function queryV1(account: EpayAccount, orderNo: string, tradeNo = "", timeoutMs = queryTimeoutMs): Promise<EpayQueryResult> {
  const clean = (text: string): string =>
    [account.merchantKey, encodeURIComponent(account.merchantKey)]
      .reduce((result, key) => result.replaceAll(key, "***"), text)
      .replace(/\p{C}+/gu, " ")
      .trim()
      .slice(0, 120);
  const unreachable = (reason: string): EpayQueryResult => ({ state: "unavailable", cause: "unreachable", reason, reply: "" });
  const unrecognized = (reason: string, reply: string): EpayQueryResult => ({ state: "unavailable", cause: "unrecognized", reason, reply: clean(reply) });
  if (!canQueryGateway(account.gatewayUrl)) {
    return unreachable("网关地址不是 https，为避免泄露商户密钥，没有主动查询");
  }
  const query = new URLSearchParams({
    act: "order", pid: account.merchantId, key: account.merchantKey, ...(tradeNo ? { trade_no: tradeNo } : {}), out_trade_no: orderNo,
  });
  let payload: unknown;
  try {
    const response = await fetch(`${account.gatewayUrl}/api.php?${query}`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
      // 不跟随任何跳转：地址里有密钥，也不能被带到内网
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return unreachable(response.status >= 300 && response.status < 400 ? "网关要求跳转，请在支付设置里填写最终地址" : `网关返回 HTTP ${response.status}`);
    }
    payload = JSON.parse((await readText(response)).replace(/^\uFEFF/, "").trim());
  } catch (error) {
    // 原始错误可能带有包含密钥的地址，只保留类型
    return unreachable(error instanceof SyntaxError ? "网关返回的不是 JSON" : error instanceof Error && error.name === "TimeoutError" ? "网关响应超时" : "无法连接网关");
  }

  const order = (typeof payload === "object" && payload !== null ? payload : {}) as Record<string, unknown>;
  const message = textOf(order.msg);
  if (textOf(order.code) !== "1") {
    // 只认这一种说法。“接口不存在”“PID不存在”是配置错误，其余措辞也不能猜
    return /订单(号|编号)?不存在/.test(message)
      ? { state: "unpaid", found: false, tradeNo: "", reason: "支付平台没有这笔订单", reply: clean(message) }
      : unrecognized("支付平台没有给出可以识别的答复", message || "（没有文字说明）");
  }
  // 先核对是不是这笔订单，再看状态
  const returnedOrderNo = textOf(order.out_trade_no);
  const returnedTradeNo = tradeNoOf(order.trade_no);
  // 不支持按交易号查询的平台会忽略 trade_no，按商户订单号返回它的第一条记录
  const isAskedTrade = tradeNo === "" || returnedTradeNo.toLowerCase() === tradeNo.toLowerCase();
  if (returnedOrderNo !== orderNo) {
    return tradeNo && isAskedTrade && returnedOrderNo
      ? { state: "other_order", reason: "支付平台显示这个交易号属于另一笔订单", reply: clean(`商户订单号 ${returnedOrderNo}`) }
      : unrecognized(returnedOrderNo ? "支付平台返回了另一笔订单" : "支付平台没有返回商户订单号", returnedOrderNo ? `商户订单号 ${returnedOrderNo}` : message);
  }
  const status = textOf(order.status);
  const money = textOf(order.money);
  // 只要是数字就算给出了金额，对不对得上由入账时核对；“10.00元”这类文字认不出来
  if (status === "1" && money !== "" && Number.isFinite(Number(money))) {
    return { state: "paid", merchantId: textOf(order.pid) || null, orderNo, tradeNo: returnedTradeNo, money, exact: isAskedTrade };
  }
  // 没有给出交易号时，说的仍然是这笔订单：照常看状态
  if (!isAskedTrade && returnedTradeNo !== "") {
    return { state: "unavailable", cause: "other_record", reason: "支付平台不支持按交易号查询", reply: "" };
  }
  if (status === "0") {
    return { state: "unpaid", found: true, tradeNo: returnedTradeNo, reason: "支付平台显示这笔订单未付款", reply: "" };
  }
  if (status === "1") {
    // 不是“金额不符”：平台没有说收到了多少。通知里有签过名的金额
    const reply = clean(order.money === undefined ? "（没有返回 money）" : `money=${JSON.stringify(order.money)}`);
    return { state: "abnormal", refused: false, tradeNo: returnedTradeNo, reason: "支付平台显示已付款，但没有返回可以识别的金额", reply };
  }
  const refused = refusedStatuses[status];
  return {
    state: "abnormal",
    refused: refused !== undefined,
    tradeNo: returnedTradeNo,
    reason: refused ? `支付平台显示这笔付款${refused}` : "支付平台返回了无法识别的付款状态",
    reply: clean(order.status === undefined ? "（没有返回 status）" : `status=${JSON.stringify(order.status)}`),
  };
}

const v1: EpayProtocol = {
  payUrl(account, payment) {
    const params: Array<[string, string]> = [
      ["pid", account.merchantId],
      ["type", payment.payType],
      ["out_trade_no", payment.orderNo],
      ["notify_url", payment.notifyUrl],
      ["return_url", payment.returnUrl],
      ["name", payment.title],
      ["money", payment.money],
    ];
    const sign = md5Sign(params, account.merchantKey);
    return `${account.gatewayUrl}/submit.php?${new URLSearchParams([...params, ["sign", sign], ["sign_type", "MD5"]])}`;
  },
  readNotice(account, params) {
    if (!md5Verify(params, account.merchantKey)) {
      return null;
    }
    const read = (name: string): string => params.get(name) ?? "";
    return {
      merchantId: read("pid"),
      orderNo: read("out_trade_no"),
      tradeNo: read("trade_no"),
      money: read("money"),
      tradeStatus: read("trade_status"),
    };
  },
  query: queryV1,
};

const protocols: Record<EpaySignType, EpayProtocol> = { MD5: v1 };

export const epay = {
  payUrl: (account: EpayAccount, payment: EpayPayment) => protocols[account.signType].payUrl(account, payment),
  /** 验签失败返回 null */
  readNotice: (account: EpayAccount, params: URLSearchParams) => protocols[account.signType].readNotice(account, params),
  query: (account: EpayAccount, orderNo: string, tradeNo?: string, timeoutMs?: number) => protocols[account.signType].query(account, orderNo, tradeNo, timeoutMs),
};
