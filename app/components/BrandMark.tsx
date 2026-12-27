/* eslint-disable @next/next/no-img-element */
import { GalleryHorizontalEnd } from "lucide-react";

/**
 * 页头的品牌标志。上传过站点图标就显示它，iconUrl 为 null 时是默认的图案。
 * 改默认的图案或样式时，lib/site-icon-settings.ts 里的默认图标要一起改。
 */
export function BrandMark({ iconUrl }: { iconUrl: string | null }) {
  // 旁边就是站点名称，图标不用再念一遍
  return iconUrl ? (
    <span className="brand-icon"><img src={iconUrl} alt="" /></span>
  ) : (
    <span className="brand-mark">
      <GalleryHorizontalEnd size={18} aria-hidden="true" />
    </span>
  );
}
