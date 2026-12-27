// 卡密的写法：生成、规范化、遮住中间、判断是否容易被猜到。只处理文字，不读数据库。
import crypto from "node:crypto";

/** 没有 0 O 1 I L：看截图手抄时最容易弄错的几个 */
export const codeAlphabet = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
/** 随机部分 5 组、每组 5 个字符，31^25 约等于 2^123 */
const groupCount = 5;
const groupLength = 5;
export const minCodeLength = 8;
export const maxCodeLength = 64;

/** 返回分组显示的写法。前缀只是为了好认，不计入随机部分 */
export function generateCode(prefix = ""): string {
  const group = (): string => Array.from({ length: groupLength }, () => codeAlphabet[crypto.randomInt(codeAlphabet.length)]).join("");
  return [prefix, ...Array.from({ length: groupCount }, group)].filter(Boolean).join("-");
}

/** 从发卡网、聊天软件复制时常带上的空格、各种短横线、全角字符和看不见的字符 */
const compact = (text: string): string => text.normalize("NFKC").replace(/[\s\p{Pd}\p{Cf}\u2212]/gu, "");

/** 保存和比较用的写法：只有大写字母和数字。不是卡密的写法时返回 null */
export function normalizeCode(text: string): string | null {
  const code = compact(text);
  // 先检查再转大写：ß 之类的字母转大写会变成别的字母
  return /^[A-Za-z0-9]+$/.test(code) && code.length >= minCodeLength && code.length <= maxCodeLength ? code.toUpperCase() : null;
}

/** 搜索时可以只输入开头几位 */
export function normalizeSearch(text: string): string | null {
  const code = compact(text);
  return /^[A-Za-z0-9]{1,64}$/.test(code) ? code.toUpperCase() : null;
}

/** 手动添加的卡密照管理员的写法显示和导出，只把空格和短横线统一成常见的 */
export const displayOf = (text: string): string =>
  text.normalize("NFKC").replace(/\p{Cf}/gu, "").replace(/[\p{Pd}\u2212]+/gu, "-").replace(/\s+/g, " ").replace(/^[\s-]+|[\s-]+$/g, "");

/** 给用户看的写法，最多露出一半：很短的卡密露出两头各 4 位就等于全部露出了 */
export function maskCode(code: string): string {
  const shown = Math.min(4, Math.floor(code.length / 4));
  return `${code.slice(0, shown)}****${code.slice(-shown)}`;
}

/** 按每个字符都是随机选的来估计，低于它就提醒。16 位随机数字约 53 位，10 位字母加数字约 52 位 */
const minBits = 50;

/** 单独看这一个卡密是否容易被猜到，返回原因 */
export function describeWeakness(code: string): string | null {
  if (new Set(code).size < 5) {
    return "重复的字符太多";
  }
  const steps = [...code].slice(1).map((character, index) => character.charCodeAt(0) - code.charCodeAt(index));
  if (steps.filter((step) => Math.abs(step) <= 1).length >= steps.length * 0.6) {
    return "是连续或重复的字符";
  }
  const pool = (/\d/.test(code) ? 10 : 0) + (/[A-Z]/.test(code) ? 26 : 0);
  return code.length * Math.log2(pool) < minBits ? "太短" : null;
}
