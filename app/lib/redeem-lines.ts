// 手动添加卡密时粘贴的多行文字：分出卡密和积分，找出一看就能猜到别的那种成组卡密。只处理文字，不读数据库。
import { setImmediate as nextTurn } from "node:timers/promises";
import { displayOf, normalizeCode } from "./redeem-code";
import type { RedeemLineProblem } from "./redeem-types";

export interface ParsedLine {
  line: number;
  code: string;
  display: string;
  credits: number;
  /** 没有分隔符，而末尾的数字像是积分 */
  tail: string | null;
}

const maxLineLength = 300;
const dash = "\\p{Pd}\\u2212";
const dashes = new RegExp(`[${dash}]{2,}`, "u");
const leadingMark = new RegExp(`^(?:[,;|\\t]|[${dash}]+)`, "u");
const numberTail = new RegExp(`([\\s${dash}]{1,20})(\\d{1,9})$`, "u");

/**
 * 在第一个分隔符处分成卡密和积分：逗号、分号、竖线、制表符，或者连续两个以上的短横线（发卡网常用 ----，中文输入法会打成 ——）。
 * 没有分隔符时积分为 null。逐个查找而不用一个长正则：很多短横线的行会让正则反复回溯，卡住整个网站。
 */
function splitLine(line: string): [code: string, credits: string | null] {
  const mark = line.search(/[,;|\t]/);
  const at = mark >= 0 ? mark : line.search(dashes);
  return at < 0 ? [line, null] : [line.slice(0, at), line.slice(at).replace(leadingMark, "").trim()];
}

/**
 * 没有分隔符的一行，末尾是不是像积分：“K7Q2-M9XR-TWPA 1000”会被当成一整张卡密，买家手里的就兑换不了。
 * 用一个短横线分组、末尾与前一组同样长的（VIP-K7Q2-1234）是正常的卡密写法；去掉末尾之后不够长的，那几位必定是卡密的一部分。
 */
function findNumberTail(line: string): string | null {
  const [tail, separator, digits] = numberTail.exec(line) ?? [];
  if (!tail || !normalizeCode(line.slice(0, -tail.length))) {
    return null;
  }
  const previous = line.split("-").at(-2);
  return separator === "-" && previous?.length === digits.length ? null : digits;
}

/** 每行一张：“卡密,积分”。没有写积分的用 credits */
export function parseLines(text: string, credits: number | undefined, maxCredits: number): { lines: ParsedLine[]; problems: RedeemLineProblem[] } {
  const lines: ParsedLine[] = [];
  const problems: RedeemLineProblem[] = [];
  text.split(/\r\n|\r|\n/).forEach((raw, index) => {
    const line = index + 1;
    if (raw.trim() === "") {
      return;
    }
    // 先统一全角和半角，否则认不出全角的分隔符和数字
    const normal = raw.length > maxLineLength ? "" : raw.normalize("NFKC").trim();
    const [first, second] = splitLine(normal);
    const code = normalizeCode(first);
    const amount = !second ? credits : /^\d{1,9}$/.test(second) ? Number(second) : NaN;
    const tail = second === null ? findNumberTail(normal) : null;
    if (!code) {
      problems.push({ line, kind: "format", message: "卡密只能有字母、数字、空格和短横线，不算空格和短横线要有 8 到 64 位" });
    } else if (amount === undefined) {
      problems.push({ line, kind: "credits", message: tail ? `没有写积分。末尾的 ${tail} 如果是积分，请用逗号隔开` : "没有写积分" });
    } else if (!amount || amount > maxCredits) {
      problems.push({ line, kind: "credits", message: `积分必须是 1 到 ${maxCredits} 的整数${second ? "" : "。这一行用的是统一填写的积分"}，上限可以在设置里修改` });
    } else {
      lines.push({ line, code, display: displayOf(first), credits: amount, tail });
    }
  });
  return { lines, problems };
}

/** 编号类的卡密（VIP0001、VIP0002）只有连续几位不同，在开头、中间、末尾都有可能 */
const seriesDigits = 4;

/**
 * 找出与其他卡密只有连续几位不同的：买到一张就能猜出别的，而且每次都猜中，失败次数限制不起作用。
 * 依次遮住每个位置的 4 位，剩下的部分相同就算。几万张时要算一会儿，因此每算完一个位置就让别的请求先处理。
 */
export async function findSeries(added: string[], saved: string[]): Promise<Set<string>> {
  const found = new Set<string>();
  for (const length of new Set(added.map((code) => code.length))) {
    const [own, others] = [added, saved].map((codes) => codes.filter((code) => code.length === length));
    for (let at = 0; at + seriesDigits <= length; at += 1) {
      const masked = (code: string): string => code.slice(0, at) + code.slice(at + seriesDigits);
      const firstWith = new Map<string, string>();
      for (const code of own) {
        const key = masked(code);
        const first = firstWith.get(key);
        if (first === undefined) {
          firstWith.set(key, code);
        } else if (first !== code) {
          found.add(first).add(code);
        }
      }
      for (const code of others) {
        const first = firstWith.get(masked(code));
        if (first !== undefined && first !== code) {
          found.add(first);
        }
      }
      await nextTurn();
    }
  }
  return found;
}
