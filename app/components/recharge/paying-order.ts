/** 去付款前记下的订单号。平台跳回时可能不带订单号，要靠它找回；只在当前标签页有效 */
const storageKey = "recharge-order";

export const payingOrder = {
  read(): string | null {
    try {
      return window.sessionStorage.getItem(storageKey);
    } catch {
      return null;
    }
  },
  save(orderNo: string): void {
    try {
      window.sessionStorage.setItem(storageKey, orderNo);
    } catch {
      // 存不了时，跳回后用最近一笔订单
    }
  },
  /** 不给订单号时一律清除；给了就只在记的是这一笔时清除 */
  clear(orderNo?: string): void {
    try {
      if (orderNo === undefined || window.sessionStorage.getItem(storageKey) === orderNo) {
        window.sessionStorage.removeItem(storageKey);
      }
    } catch {
      // 同上
    }
  },
};
