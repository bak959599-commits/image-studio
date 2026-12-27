import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { fileProblem, squareFit } from "../components/admin/site-icon/icon-image";
import { BrandMark } from "../components/BrandMark";
import { defaultSiteIcon } from "../lib/site-icon-settings";
import { siteIconFormats, siteIconTypes } from "../lib/site-icon-types";

describe("上传之前把图放进正方形", () => {
  test("大图等比缩小，小图不放大，短的一边居中", () => {
    const cases: Array<[[number, number], ReturnType<typeof squareFit>]> = [
      [[2048, 2048], { side: 512, x: 0, y: 0, width: 512, height: 512 }],
      [[2048, 1024], { side: 512, x: 0, y: 128, width: 512, height: 256 }],
      [[1000, 3000], { side: 512, x: 170, y: 0, width: 171, height: 512 }],
      [[512, 512], { side: 512, x: 0, y: 0, width: 512, height: 512 }],
      [[64, 32], { side: 64, x: 0, y: 16, width: 64, height: 32 }],
      [[1, 1], { side: 1, x: 0, y: 0, width: 1, height: 1 }],
      [[9000, 3], { side: 512, x: 0, y: 255, width: 512, height: 1 }], // 细长的图不能缩没了
    ];
    for (const [[width, height], fit] of cases) {
      expect({ width, height, fit: squareFit(width, height) }).toEqual({ width, height, fit });
    }
  });

  test("不论什么尺寸，都整个放得下，而且紧贴着两条边", () => {
    for (let width = 1; width < 4000; width += 37) {
      for (let height = 1; height < 4000; height += 41) {
        const fit = squareFit(width, height);
        const inside = fit.x >= 0 && fit.y >= 0 && fit.x + fit.width <= fit.side && fit.y + fit.height <= fit.side;
        const touches = Math.max(fit.width, fit.height) === fit.side && fit.side === Math.min(512, Math.max(width, height));
        if (!inside || !touches || !Object.values(fit).every(Number.isInteger)) {
          throw new Error(`${width}x${height}: ${JSON.stringify(fit)}`);
        }
      }
    }
  });
});

test("选错文件时说清楚能用什么", () => {
  for (const type of siteIconTypes) {
    expect(fileProblem({ type, size: 10 })).toBeNull();
  }
  for (const type of ["image/svg+xml", "image/gif", "image/x-icon", "image/heic", "text/html", ""]) {
    expect(fileProblem({ type, size: 10 })).toContain(siteIconFormats);
  }
  expect(fileProblem({ type: "image/png", size: 0 })).toContain("空的");
});

describe("页头的品牌标志", () => {
  const markup = (iconUrl: string | null): string => renderToStaticMarkup(createElement(BrandMark, { iconUrl }));

  test("上传过就用上传的，没有就是原来的图案", () => {
    expect(markup("/api/site-icon?v=1")).toContain('<span class="brand-icon"><img src="/api/site-icon?v=1" alt=""/></span>');
    expect(/^<span class="brand-mark"><svg [^>]*lucide-gallery-horizontal-end[^>]*>.*<\/svg><\/span>$/.test(markup(null))).toBe(true);
  });

  test("默认图标和页头的默认图案是同一个图案、同一种蓝", () => {
    const icon = new TextDecoder().decode(defaultSiteIcon.bytes);
    const shapes = Array.from(markup(null).matchAll(/<(?:path|rect) [^>]*?(?=\/?>)/g), ([shape]) => shape);
    expect(shapes.length).toBe(3);
    for (const shape of shapes) {
      expect(icon).toContain(`${shape}/>`);
    }
    const accent = /--accent: (#[0-9a-f]{6});/.exec(readFileSync("app/globals.css", "utf8"))?.[1];
    expect(icon).toContain(`rx="6.48" fill="${accent}"`);
    expect(/<script|<style|style=|href|on\w+=/i.test(icon)).toBe(false);
  });
});
