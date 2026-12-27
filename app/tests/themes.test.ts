import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { readTheme, themes } from "../lib/themes";

type Vars = Record<string, string>;
type Rgb = [number, number, number];

const css = (name: string): string => readFileSync(path.join("app", name), "utf8").replace(/\r/g, "").replace(/\/\*[\s\S]*?\*\//g, "");
const [globals, palette, themeCss] = ["globals.css", "palette.css", "themes.css"].map(css);

/** Declarations of every rule with exactly this selector, later ones win */
function rule(sheet: string, selector: string): Vars {
  const vars: Vars = {};
  for (const [, body] of sheet.matchAll(new RegExp(`(?:^|\\n)${selector.replace(/[[\]()*+?.\\^$|]/g, "\\$&")} \\{([^}]*)\\}`, "g"))) {
    for (const [, name, value] of body.matchAll(/([\w-]+):\s*((?:"[^"]*"|[^;"])+);/g)) {
      vars[name] = value.trim();
    }
  }
  return vars;
}

const ids: string[] = themes.map(({ id }) => id);
const base: Vars = { ...rule(globals, ":root"), ...rule(palette, ":root") };
const themeSelector = (id: string): string => `:root[data-theme="${id}"]`;
const varsOf = (id: string): Vars => ({ ...base, ...rule(themeCss, themeSelector(id)) });

function rgb(value: string, vars: Vars): Rgb {
  const named = { white: "#ffffff", black: "#000000" }[value] ?? value;
  const variable = /^var\((--[\w-]+)\)$/.exec(named);
  if (variable) {
    return rgb(vars[variable[1]], vars);
  }
  const mix = /^color-mix\(in srgb, (.+) (\S+?)%?, (.+)\)$/.exec(named.replace(/ var\((--[\w-]+)\),/, (_, name: string) => ` ${vars[name]},`));
  if (mix) {
    const [a, b, share] = [rgb(mix[1], vars), rgb(mix[3], vars), parseFloat(mix[2]) / 100];
    return a.map((channel, index) => channel * share + b[index] * (1 - share)) as Rgb;
  }
  if (!/^#[0-9a-f]{6}$/.test(named)) {
    throw new Error(`not a plain colour: ${value}`);
  }
  return [1, 3, 5].map((at) => parseInt(named.slice(at, at + 2), 16)) as Rgb;
}

const linear = (channel: number): number => (channel / 255 <= 0.04045 ? channel / 255 / 12.92 : ((channel / 255 + 0.055) / 1.055) ** 2.4);
const luminance = (color: Rgb): number => color.map(linear).reduce((sum, channel, index) => sum + channel * [0.2126, 0.7152, 0.0722][index], 0);
function contrast(a: Rgb, b: Rgb): number {
  const [light, dark] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (light + 0.05) / (dark + 0.05);
}

function lab(color: Rgb): Rgb {
  const [r, g, b] = color.map(linear);
  const [x, y, z] = [(0.4124 * r + 0.3576 * g + 0.1805 * b) / 0.95047, 0.2126 * r + 0.7152 * g + 0.0722 * b, (0.0193 * r + 0.1192 * g + 0.9505 * b) / 1.08883].map((t) => (t > 216 / 24389 ? Math.cbrt(t) : ((24389 / 27) * t + 16) / 116));
  return [116 * y - 16, 500 * (x - y), 200 * (y - z)];
}

/** CIEDE2000: how different two colours look */
function difference(first: Rgb, second: Rgb): number {
  const [[l1, a1, b1], [l2, a2, b2]] = [lab(first), lab(second)];
  const rad = Math.PI / 180;
  const seventh = (value: number): number => Math.sqrt(value ** 7 / (value ** 7 + 25 ** 7));
  const stretch = 1.5 - 0.5 * seventh((Math.hypot(a1, b1) + Math.hypot(a2, b2)) / 2);
  const [c1, c2] = [Math.hypot(a1 * stretch, b1), Math.hypot(a2 * stretch, b2)];
  const [h1, h2] = [[a1, b1], [a2, b2]].map(([a, b]) => (Math.atan2(b, a * stretch) / rad + 360) % 360);
  const turn = ((h2 - h1 + 540) % 360) - 180;
  const hue = (h1 + turn / 2 + 360) % 360;
  const [light, chroma] = [(l1 + l2) / 2, (c1 + c2) / 2];
  const t = 1 - 0.17 * Math.cos((hue - 30) * rad) + 0.24 * Math.cos(2 * hue * rad) + 0.32 * Math.cos((3 * hue + 6) * rad) - 0.2 * Math.cos((4 * hue - 63) * rad);
  const x = (l2 - l1) / (1 + (0.015 * (light - 50) ** 2) / Math.sqrt(20 + (light - 50) ** 2));
  const y = (c2 - c1) / (1 + 0.045 * chroma);
  const z = (2 * Math.sqrt(c1 * c2) * Math.sin((turn / 2) * rad)) / (1 + 0.015 * chroma * t);
  const rotation = -2 * seventh(chroma) * Math.sin(60 * Math.exp(-(((hue - 275) / 25) ** 2)) * rad);
  return Math.sqrt(x * x + y * y + z * z + rotation * y * z);
}

/** What [data-area] resolves to under a theme: the shared rule, the section's own colour, then the theme's exceptions */
function areaVars(area: string, id: string): Vars {
  const vars = { ...varsOf(id), ...rule(palette, ":root [data-area]") };
  for (const [sheet, prefix] of [[palette, ":root "], [themeCss, `${themeSelector(id)} `]]) {
    for (const [, selectors, body] of sheet.matchAll(/(?:^|\n)([^{}\n]*\[data-area[^{}]*?) \{([^}]*)\}/g)) {
      const applies = selectors.split(/,\s*(?=:root)/).some((selector) => selector.trim() === `${prefix}[data-area]` && sheet === themeCss || selector.trim() === `${prefix}[data-area="${area}"]`);
      if (applies) {
        Object.assign(vars, rule(`\nx {${body}}`, "x"));
      }
    }
  }
  return vars;
}

const mainMenu = ["workbench", "history", "canvas", "cases", "templates", "admin"];
const menus = [mainMenu, ["overview", "users", "groups", "models", "credits", "payments", "cards", "history", "settings"], ["params", "chat", "list"]];

describe("colour themes", () => {
  test("a cookie that is not in the list means the default theme", () => {
    expect(readTheme("violet")).toBe("violet");
    for (const value of [undefined, "", "VIOLET", "no-such-theme", "__proto__", '"><script>', "blue; x=1"]) {
      expect(readTheme(value)).toBe("blue");
    }
  });

  test("every theme has its colours and its swatch, and there are no others", () => {
    const inCss = (pattern: RegExp): string[] => [...new Set(Array.from(themeCss.matchAll(pattern), (match) => match[1]))].sort();
    expect(inCss(/data-swatch="([^"]+)"/g)).toEqual([...ids].sort());
    expect(inCss(/data-theme="([^"]+)"/g)).toEqual(ids.filter((id) => id !== "blue").sort());
  });

  test("a light theme replaces everything that is derived from the main colour", () => {
    for (const id of ids.filter((name) => name !== "blue" && name !== "dark")) {
      const vars = rule(themeCss, themeSelector(id));
      expect(["--accent", "--primary-hover", "--link", "--current", "--current-soft", "--focus-ring", "--login-page", "--area-brand-soft", "--check-on"].filter((name) => !(name in vars))).toEqual([]);
      expect(vars["--check-on"]).toContain(`fill='%23${vars["--accent"].slice(1)}'`);
      expect(vars["--focus-ring"]).toBe(`rgba(${rgb(vars["--accent"], vars).join(", ")}, 0.28)`);
    }
    for (const id of ids.filter((name) => name !== "dark")) {
      expect(rule(themeCss, `[data-swatch="${id}"]`).background).toBe(varsOf(id)["--accent"]);
      for (const status of ["success", "running", "warning", "danger", "idle"]) {
        expect(varsOf(id)[`--${status}`]).toBe(base[`--${status}`]); // the meaning of a status colour does not depend on the theme
      }
    }
  });

  for (const id of ids) {
    test(`${id}: text and controls are readable`, () => {
      const vars = varsOf(id);
      const ratio = (front: string, back: string): number => contrast(rgb(`var(--${front})`, vars), rgb(`var(--${back})`, vars));
      const text: Array<[string, string[]]> = [
        ["on-color", ["primary", "primary-hover"]],
        ["ink", ["bg", "surface", "backdrop", "fill", "fill-strong", "current-soft", "login-page"]],
        ["muted", ["bg", "surface", "backdrop", "fill", "current-soft", "login-page"]],
        ["link", ["bg", "surface", "backdrop", "fill", "fill-strong", "current-soft", "login-page"]],
        ...["ink", "muted", "link"].map((name): [string, string[]] => [name, ["running-soft", "warning-soft"]]), // the site notice
        ["current", ["surface", "fill", "fill-strong", "current-soft"]],
        ...["success", "running", "warning", "danger", "idle"].map((status): [string, string[]] => [status, ["surface", `${status}-soft`]]),
        ...["mode-text", "mode-image", "source-official", "source-codex", "category"].map((name): [string, string[]] => [name, ["surface", "backdrop"]]),
      ];
      for (const [front, backs] of text) {
        for (const back of backs) {
          expect({ front, back, enough: ratio(front, back) >= 4.495 }).toEqual({ front, back, enough: true });
        }
      }
      for (const [front, back] of [["accent", "surface"], ["accent", "backdrop"], ["field-line", "surface"], ["field-line", "fill"], ["primary", "surface"]]) {
        expect({ front, back, enough: ratio(front, back) >= 3 }).toEqual({ front, back, enough: true });
      }
    });

    test(`${id}: sections in one menu can be told apart, and their labels are readable`, () => {
      for (const menu of menus) {
        const colors = menu.map((area) => {
          const vars = areaVars(area, id);
          const [solid, soft] = [rgb("var(--area)", vars), rgb("var(--area-soft)", vars)];
          expect(contrast(rgb("var(--on-color)", vars), solid)).toBeGreaterThan(4.495);
          expect(contrast(rgb("var(--muted)", vars), soft)).toBeGreaterThan(4.495);
          expect(contrast(rgb("color-mix(in srgb, var(--area) var(--area-ink-share), var(--area-ink-mix))", vars), soft)).toBeGreaterThan(4.495);
          return { area, solid };
        });
        for (const [index, first] of colors.entries()) {
          for (const second of colors.slice(index + 1)) {
            expect({ pair: `${first.area}/${second.area}`, apart: difference(first.solid, second.solid) >= 9.5 }).toEqual({ pair: `${first.area}/${second.area}`, apart: true });
          }
        }
      }
    });
  }

  test("everything else uses variables, so that it follows the theme", () => {
    const fixed = /#[0-9a-f]{3,8}\b|\brgba?\(|\b(?:white|black)\b(?!-)/i;
    for (const sheet of [globals, palette, css("recharge.css"), css("../components/canvas/canvas.css")]) {
      expect(sheet).not.toContain("data-theme");
      const rules = Array.from(sheet.replace(/url\("[^"]*"\)/g, "").matchAll(/([^{}]*)\{([^{}]*)\}/g), ([, selector, body]) => ({ selector: selector.trim(), body }));
      const onImages = (body: string): boolean => /background: rgba\(0, 0, 0, [\d.]+\);\s*color: #fff;/.test(body); // a caption on a picture looks the same in every theme
      expect(rules.filter(({ body, selector }) => !/^:root(?: \[data-area[^,]*)?(?:,\s*:root \[data-area[^,]*)*$/.test(selector) && fixed.test(body) && !onImages(body)).map(({ selector }) => selector)).toEqual([]);
    }
    const files = readdirSync("components", { recursive: true, encoding: "utf8" }).filter((file) => /\.tsx?$/.test(file));
    expect(files.length).toBeGreaterThan(50);
    expect(files.filter((file) => /["'`]#[0-9a-f]{3,8}["'`]/i.test(readFileSync(path.join("components", file), "utf8")))).toEqual([]);
  });
});
