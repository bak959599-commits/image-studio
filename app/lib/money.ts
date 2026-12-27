// 人民币金额。只用整数“分”存储和计算；与“元”的互换通过字符串完成，不经过浮点数。

/** 任何金额都不超过 ¥100,000.00 */
export const maxAmountFen = 10_000_000;

const strictYuan = /^(0|[1-9]\d{0,6})(?:\.(\d{1,2}))?$/;
/** 支付平台可能返回 "10"、"1.1" 或 "1.100"：多余的小数位只能是 0 */
const looseYuan = /^(0|[1-9]\d{0,6})(?:\.(\d{1,2})0{0,8})?$/;

function toFen(match: RegExpMatchArray | null): number | null {
  if (!match) {
    return null;
  }
  const fen = Number(`${match[1]}${(match[2] ?? "").padEnd(2, "0")}`);
  return fen <= maxAmountFen ? fen : null;
}

/** 用户或管理员填写的金额，例如 "10" 或 "10.50"；格式不对时返回 null */
export function parseYuan(text: string): number | null {
  return toFen(text.match(strictYuan));
}

/** 支付平台返回的金额。数值相同即可，不要求写法相同；无法精确表示为分时返回 null */
export function parseGatewayAmount(text: string): number | null {
  return toFen(text.match(looseYuan));
}

/** 1000 -> "10.00" */
export function formatFen(fen: number): string {
  const digits = String(fen).padStart(3, "0");
  return `${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

/** 充值金额对应的积分，不足 1 积分的部分舍去 */
export function creditsForFen(fen: number, creditsPerYuan: number): number {
  return Number((BigInt(fen) * BigInt(creditsPerYuan)) / BigInt(100));
}
