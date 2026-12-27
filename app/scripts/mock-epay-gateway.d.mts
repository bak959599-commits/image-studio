import type { Server } from "node:http";

export interface MockEpayOrder {
  orderNo: string;
  tradeNo: string;
  pid: string;
  type: string;
  name: string;
  money: string;
  notifyUrl: string;
  returnUrl: string;
  /** 0 未付款、1 已付款、2 已退款、3 已冻结、4 预授权 */
  status: number;
}

export interface MockEpayNotice {
  params?: Record<string, string>;
  /** 用别的密钥签名 */
  key?: string;
  /** 直接指定签名 */
  sign?: string;
  method?: "GET" | "POST";
}

export const defaultPid: string;
export const defaultKey: string;
export function makeSign(params: Record<string, string>, key: string): string;
export function createMockEpay(options?: { pid?: string; key?: string; legacy?: boolean }): {
  server: Server;
  /** 平台的订单表，按创建顺序；legacy 时同一个商户订单号可以有多条 */
  rows: MockEpayOrder[];
  /** 每个商户订单号最近打开的一条 */
  orders: Map<string, MockEpayOrder>;
  requests: Array<{ method: string; path: string; query: Record<string, string> }>;
  notify(order: MockEpayOrder, notice?: MockEpayNotice): Promise<{ status: number; text: string; accepted: boolean }>;
  returnUrl(order: MockEpayOrder): string;
  signed(params: Record<string, string>, key?: string): Record<string, string>;
  noticeParams(order: MockEpayOrder): Record<string, string>;
  setControl(control: { query?: unknown; ignoreTradeNo?: boolean }): void;
};
