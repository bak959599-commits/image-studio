"use client";

import { useState } from "react";
import { Check } from "lucide-react";
import { readTheme, themeCookie, themes } from "@/lib/themes";
import type { ThemeId } from "@/lib/themes";

const yearInSeconds = 365 * 24 * 60 * 60;

/** 选择颜色主题，马上生效。写进 cookie，下次由 app/layout.tsx 在服务器上写好 data-theme，打开页面时不会先闪一下默认颜色 */
export function ThemePicker() {
  const [current, setCurrent] = useState(() => readTheme(document.documentElement.dataset.theme)); // 只在读到账号后显示，不会在服务器上渲染

  function choose(id: ThemeId): void {
    document.documentElement.dataset.theme = id;
    document.cookie = `${themeCookie}=${id}; path=/; max-age=${yearInSeconds}; samesite=lax`;
    setCurrent(id);
  }

  return (
    <div className="theme-picker" role="group" aria-labelledby="theme-picker-title">
      <span id="theme-picker-title">颜色主题</span>
      <div>
        {themes.map(({ id, name }) => (
          <button key={id} type="button" aria-pressed={id === current} onClick={() => choose(id)}>
            <span data-swatch={id} aria-hidden="true">{id === current ? <Check /> : null}</span>
            {name}
          </button>
        ))}
      </div>
    </div>
  );
}
