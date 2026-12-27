// 站点图标的默认图案、版本号和保存内容的解析。不读数据库，由 lib/db.ts 和 lib/site-icon.ts 使用。
import { createHash } from "node:crypto";
import { z } from "zod";
import { siteIconTypes } from "./site-icon-types";
import type { SiteIcon } from "./site-icon-types";

/** 保存在 app_settings.site_icon，图片本身另存在 site_icon_data */
const savedSchema = z.object({
  type: z.enum(siteIconTypes),
  version: z.string().regex(/^[0-9a-f]{16}$/),
  bytes: z.number().int().positive(),
  updatedAt: z.string().datetime(),
});
export type SavedSiteIcon = z.output<typeof savedSchema>;

/** 每个页面都要读它：没有保存过，或者内容损坏，都按默认图标处理 */
export function parseSiteIcon(json: string | null): SavedSiteIcon | null {
  try {
    return savedSchema.parse(JSON.parse(json ?? "null"));
  } catch {
    return null;
  }
}

/** 由内容算出来：内容相同版本就相同，因此带版本号的地址可以一直缓存 */
export const siteIconVersion = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex").slice(0, 16);

/**
 * 默认图标，和页头默认的品牌标志（components/BrandMark.tsx 和 .brand-mark）一个样子：圆角是边长的 27%，图案是 lucide 的 GalleryHorizontalEnd，占 0.95 / 1.5。
 * 页头的底色跟着主题变，这里固定用默认主题的蓝色：图标对所有人是同一个文件。
 */
export const defaultSiteIcon = {
  type: "image/svg+xml",
  bytes: new TextEncoder().encode(
    '<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 24 24">' +
      '<rect width="24" height="24" rx="6.48" fill="#0071e3"/>' +
      '<g transform="translate(4.4 4.4) scale(0.63333)" fill="none" stroke="#ffffff" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' +
      '<path d="M2 7v10"/><path d="M6 5v14"/><rect width="12" height="18" x="10" y="3" rx="2"/>' +
      "</g></svg>",
  ),
};
export const defaultSiteIconVersion = siteIconVersion(defaultSiteIcon.bytes);

export const publicSiteIcon = (saved: SavedSiteIcon | null): SiteIcon => ({
  url: `/api/site-icon?v=${saved?.version ?? defaultSiteIconVersion}`,
  custom: saved !== null,
});
