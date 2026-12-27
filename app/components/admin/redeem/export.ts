// 复制和下载卡密一律走导出接口：它会记下哪些已经交出去，避免同一张卖给两个人。不依赖界面，便于测试。
import { redeemCodeStatuses } from "@/lib/redeem-types";
import type { RedeemCodeStatus } from "@/lib/redeem-types";
import { codeStatus } from "./labels";

export type ExportSource =
  /** 列表当前的筛选条件；search 是搜索框里的内容 */
  | { kind: "filter"; filters: Record<string, string>; search: string; label: string }
  | { kind: "batch"; batchId: string; label: string }
  /** 选中的若干张。接口不看它们能不能用，要在界面上挑出来 */
  | { kind: "ids"; codes: Array<{ id: string; status: RedeemCodeStatus; isOut: boolean }>; label: string }
  /** 重新下载以前的某一次导出 */
  | { kind: "again"; exportId: string; label: string };

export interface ExportChoice {
  format: "text" | "csv";
  /** 包括已经交出去过的 */
  withExported: boolean;
  /** 包括已兑换、停用、作废、过期的，买家兑换不了 */
  withAll: boolean;
}

export const defaultChoice: ExportChoice = { format: "text", withExported: false, withAll: false };

/** 不传 status 就是只要可用的，不传 exported 就是只要没有交出过的；要全部必须明确传空字符串 */
export function exportBody(source: ExportSource, { format, withAll, withExported }: ExportChoice): Record<string, unknown> {
  if (source.kind === "ids") {
    return { format, ids: source.codes.filter(({ status }) => withAll || status === "active").map(({ id }) => id) };
  }
  // 已经按状态筛选时，withAll 表示知道它们不能兑换，范围仍以筛选为准
  const every = withAll && !(source.kind === "filter" && source.filters.status) ? { status: "" } : {};
  if (source.kind === "again") {
    return { format, exportId: source.exportId, ...every };
  }
  const scope = source.kind === "batch" ? { batchId: source.batchId } : { ...Object.fromEntries(Object.entries(source.filters).filter(([, value]) => value !== "")), ...(source.search ? { q: source.search } : {}) };
  return { format, ...scope, ...every, ...(withExported ? { exported: "" } : {}) };
}

/** 列表按“已作废”等筛选时，导出的全都兑换不了；返回状态的名字，否则为空 */
export function unusableFilter(source: ExportSource): string {
  const status = source.kind === "filter" ? redeemCodeStatuses.find((value) => value === source.filters.status) : undefined;
  return status && status !== "active" ? codeStatus[status].label : "";
}

/** 按现在的筛选和勾选，会导出哪些 */
export function scopeText(source: ExportSource, { withAll, withExported }: Pick<ExportChoice, "withAll" | "withExported">): string {
  const status = unusableFilter(source) || (source.kind === "filter" && source.filters.status ? "可用" : withAll ? "所有状态" : "可用");
  const exported = source.kind === "filter" ? source.filters.exported : "";
  if (!exported && withExported) {
    return `这次导出：${status}的卡密，包括已经交出过的。`;
  }
  return `这次导出：${status}、${exported === "yes" ? "已经" : "还没有"}交出过的卡密。`;
}

/** 选中的里面有哪些买家兑换不了，各有几张，例如“1 张已作废、2 张已过期”；都可用时为空 */
export function unusableText(codes: Array<{ status: RedeemCodeStatus }>): string {
  return redeemCodeStatuses
    .map((status) => [status, codes.filter((code) => code.status === status).length] as const)
    .filter(([status, count]) => status !== "active" && count > 0)
    .map(([status, count]) => `${count} 张${codeStatus[status].label}`)
    .join("、");
}

export interface ExportedFile {
  format: ExportChoice["format"];
  content: string;
  /** 这次导出的编号，用来重新下载 */
  exportId: string;
  count: number;
  /** 重新下载时，那次导出的里面有几张现在不能用了 */
  skipped: number;
  fileName: string;
}

export async function readExport(response: Response, format: ExportChoice["format"]): Promise<ExportedFile> {
  const { headers } = response;
  const exportId = headers.get("X-Export-Id");
  if (!exportId) {
    // 前面的代理可能返回 200 和一个网页。这时卡密可能已经记为交出，算作不知道结果（见 isUncertain）
    throw new Error("收到的不是卡密文件");
  }
  return {
    format,
    // 保留开头的 BOM：没有它，Excel 打开 CSV 会乱码。response.text() 会把它去掉
    content: new TextDecoder("utf-8", { ignoreBOM: true }).decode(await response.arrayBuffer()),
    exportId,
    count: Number(headers.get("X-Total-Count") ?? 0),
    skipped: Number(headers.get("X-Skipped-Count") ?? 0),
    fileName: headers.get("Content-Disposition")?.match(/filename="([^"]+)"/)?.[1] ?? `redeem-codes.${format === "csv" ? "csv" : "txt"}`,
  };
}

const previewLines = 500;

/** 文本框里最多显示这么多行；复制和下载始终是全部 */
export function previewOf(content: string): { text: string; cut: boolean } {
  const lines = content.replace(/^\uFEFF/, "").trimEnd().split(/\r?\n/);
  return { text: lines.slice(0, previewLines).join("\n"), cut: lines.length > previewLines };
}
