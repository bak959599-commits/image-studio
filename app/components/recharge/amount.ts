import { creditsForFen, formatFen, parseYuan } from "@/lib/money";

/** 填写的金额能不能充值，以及对应多少积分。没有填写时两者都没有 */
export function readAmount(
  text: string,
  { minAmount, maxAmount, creditsPerYuan }: { minAmount: string; maxAmount: string; creditsPerYuan: number },
): { amount: string; credits: number } | { problem: string } {
  const typed = text.normalize("NFKC").trim(); // 全角数字和小数点
  if (typed === "") {
    return { problem: "" };
  }
  const fen = parseYuan(typed);
  if (fen === null && !/^\d+(\.\d{1,2})?$/.test(typed)) {
    return { problem: "请填写数字，最多两位小数，例如 12.50" };
  }
  if (fen === null || fen < (parseYuan(minAmount) ?? 0) || fen > (parseYuan(maxAmount) ?? 0)) {
    return { problem: `金额需要在 ${minAmount} 到 ${maxAmount} 元之间` };
  }
  return { amount: formatFen(fen), credits: creditsForFen(fen, creditsPerYuan) };
}

/** "10.00" -> "¥10"，"12.50" -> "¥12.50" */
export const shortYuan = (amount: string): string => `¥${amount.replace(/\.00$/, "")}`;
