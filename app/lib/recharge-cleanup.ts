import { atomic } from "./db";
import { deleteStaleOrders } from "./recharge-store";

/**
 * 未付款的订单保留多久。不能太短：通知丢失的已付款订单在本站一直是未付款，删掉之后就查不出是谁付的钱；
 * 付款链接在平台那边也不会过期。
 */
export const unpaidOrderDays = 365;
/** 超过这么多天的，每个用户只留最近的若干笔 */
export const crowdedOrderDays = 30;
export const keepUnpaidPerUser = 200;

const daysAgo = (days: number): string => new Date(Date.now() - days * 86_400_000).toISOString();

/** 清理很久没有付款的订单，由 worker 定期调用。规则见 deleteStaleOrders */
export function cleanupRechargeOrders(): number {
  return atomic((database) =>
    deleteStaleOrders(database, { expiredBefore: daysAgo(unpaidOrderDays), crowdedBefore: daysAgo(crowdedOrderDays), keepPerUser: keepUnpaidPerUser }),
  );
}
