/** 颜色主题。颜色在 app/themes.css，按 <html data-theme> 生效；没有选过时用第一个 */
export const themes = [
  { id: "blue", name: "蓝色" },
  { id: "violet", name: "紫色" },
  { id: "green", name: "绿色" },
  { id: "orange", name: "橙色" },
  { id: "pink", name: "粉色" },
  { id: "graphite", name: "石墨" },
  { id: "dark", name: "深色" },
] as const;

export type ThemeId = (typeof themes)[number]["id"];

export const themeCookie = "image_gen_theme";

/** cookie 可以被随意改动，不在清单里的一律当作默认 */
export function readTheme(value: string | undefined): ThemeId {
  return themes.find(({ id }) => id === value)?.id ?? themes[0].id;
}
