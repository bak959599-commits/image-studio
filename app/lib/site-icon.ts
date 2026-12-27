// 站点图标：上传、恢复默认，以及不用登录就能读取的图标文件。
// 图片存在数据库里而不是存成文件：备份和恢复数据库时自动带上它，也不会留下没人用的文件。
import { assertActiveAdmin } from "./admin-security";
import { CodedError } from "./coded-error";
import { atomic, deleteAppSetting, getAppSetting, nowIso, setAppSetting } from "./db";
import { handleRouteError } from "./http";
import { defaultSiteIcon, defaultSiteIconVersion, parseSiteIcon, publicSiteIcon, siteIconVersion } from "./site-icon-settings";
import type { SavedSiteIcon } from "./site-icon-settings";
import { siteIconFormats, siteIconTypes } from "./site-icon-types";
import type { SiteIcon } from "./site-icon-types";
import { detectImageMime } from "./storage";

/** 只看文件头判断是什么图片。declared 是上传时声明的类型，和内容不一致的不收 */
export function saveSiteIcon(adminId: string, bytes: Uint8Array, declared: string): SiteIcon {
  if (bytes.length === 0) {
    throw new CodedError("这个文件是空的，请换一张图片", 400, "icon_empty");
  }
  const detected = detectImageMime(bytes);
  const type = siteIconTypes.find((item) => item === detected);
  if (!type) {
    throw new CodedError(`站点图标只支持 ${siteIconFormats} 图片，这个文件不是`, 400, "icon_unsupported");
  }
  if (type !== declared) {
    throw new CodedError(`文件的格式和内容对不上，请换一张 ${siteIconFormats} 图片`, 400, "icon_type_mismatch");
  }
  return atomic(() => {
    const { email } = assertActiveAdmin(adminId);
    const saved: SavedSiteIcon = { type, version: siteIconVersion(bytes), bytes: bytes.length, updatedAt: nowIso() };
    setAppSetting("site_icon", JSON.stringify(saved));
    setAppSetting("site_icon_data", Buffer.from(bytes).toString("base64"));
    console.log(`site icon changed by ${email} at ${saved.updatedAt}: ${type}, ${saved.bytes} bytes, version ${saved.version}`);
    return publicSiteIcon(saved);
  });
}

export function resetSiteIcon(adminId: string): SiteIcon {
  return atomic(() => {
    const { email } = assertActiveAdmin(adminId);
    const removed = [deleteAppSetting("site_icon"), deleteAppSetting("site_icon_data")];
    if (removed.includes(true)) {
      console.log(`site icon reset to the default by ${email} at ${nowIso()}`);
    }
    return publicSiteIcon(null);
  });
}

function readSiteIcon(): { type: string; bytes: Uint8Array<ArrayBuffer>; version: string } {
  const saved = parseSiteIcon(getAppSetting("site_icon"));
  if (saved) {
    const bytes = Buffer.from(getAppSetting("site_icon_data") ?? "", "base64");
    // 图片丢失或损坏时退回默认图标。版本对不上，下面就不会让它按“这个版本”长期缓存
    if (siteIconVersion(bytes) === saved.version) {
      return { type: saved.type, bytes, version: saved.version };
    }
  }
  return { ...defaultSiteIcon, version: defaultSiteIconVersion };
}

/** requested 是地址里的版本号。只有它就是现在的版本时才能长期缓存：旧地址拿到的也是现在的图标，缓存久了以后换回来就错了 */
export function siteIconResponse(requested: string | null): Response {
  try {
    const { bytes, type, version } = readSiteIcon();
    return new Response(bytes, {
      headers: {
        "Content-Type": type,
        "Cache-Control": requested === version ? "public, max-age=31536000, immutable" : "public, max-age=300",
        // 直接打开这个地址时，里面的内容也不能运行脚本或加载别的东西
        "Content-Security-Policy": "default-src 'none'",
        "X-Content-Type-Options": "nosniff",
      },
    });
  } catch (error) {
    const response = handleRouteError(error);
    response.headers.set("Cache-Control", "no-store"); // /favicon.ico 有后缀，CDN 会缓存没有写明的错误
    return response;
  }
}
