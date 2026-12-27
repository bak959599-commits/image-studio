// “站点设置”提交前的检查，直接指出是哪一格。最终以服务端的校验（lib/validation.ts 的 updateAdminSettingsSchema）为准。
import { cleanLine, countChars } from "@/lib/notice-types";
import { siteSettingLimits } from "@/lib/types";

export interface SiteForm {
  siteTitle: string;
  siteSubtitle: string;
  creditUnit: string;
  usdCnyRate: number;
  priceMarkup: number;
  imageRetentionDays: number;
}

export interface SiteProblem {
  field: keyof SiteForm;
  text: string;
}

export function siteProblem(form: SiteForm): SiteProblem | null {
  const line = (field: "siteTitle" | "siteSubtitle" | "creditUnit", name: string, max: number): SiteProblem | null => {
    const length = countChars(cleanLine(form[field]));
    return length === 0 ? { field, text: `请填写${name}` } : length > max ? { field, text: `${name}最多 ${max} 个字，现在有 ${length} 个` } : null;
  };
  const between = (field: "usdCnyRate" | "priceMarkup", name: string, { max, min }: { min: number; max: number }): SiteProblem | null =>
    form[field] >= min && form[field] <= max ? null : { field, text: `${name}需要在 ${min} 到 ${max} 之间` };
  const { creditUnit, priceMarkup, retentionDays, subtitle, title, usdCnyRate } = siteSettingLimits;
  const days = form.imageRetentionDays;
  return (
    line("siteTitle", "站点标题", title) ??
    line("siteSubtitle", "站点副标题", subtitle) ??
    line("creditUnit", "积分名称", creditUnit) ??
    between("usdCnyRate", "美元兑人民币汇率", usdCnyRate) ??
    between("priceMarkup", "加价倍数", priceMarkup) ??
    (Number.isInteger(days) && days >= 0 && days <= retentionDays ? null : { field: "imageRetentionDays", text: `图片自动删除天数需要是 0 到 ${retentionDays} 的整数` })
  );
}
