// 站点图标的类型和限制，前后端共用，不能引用 node 的模块。

const maxMegabytes = 1;
export const siteIconLimits = {
  bytes: maxMegabytes * 1024 * 1024,
  /** 写在说明和报错里 */
  sizeText: `${maxMegabytes} MB`,
  /** 后台页面上传之前把图缩小到这么大（正方形的边长） */
  side: 512,
  /** 建议的最小边长 */
  suggestedSide: 256,
};

/** 没有 SVG：它可以带脚本，而图标的地址谁都能直接打开 */
export const siteIconTypes = ["image/png", "image/jpeg", "image/webp"] as const;
export type SiteIconType = (typeof siteIconTypes)[number];
/** 写在说明和报错里，与 siteIconTypes 一致 */
export const siteIconFormats = "PNG、JPG、WebP";

export interface SiteIcon {
  /** 带版本号的地址，图标一换地址就变，浏览器和 CDN 里的旧图标不会再用到 */
  url: string;
  /** 管理员上传过。否则是内置的默认图标 */
  custom: boolean;
}
