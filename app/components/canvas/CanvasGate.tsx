"use client";

import dynamic from "next/dynamic";
import Link from "next/link";
import { useEffect, useState } from "react";
import { phoneLayout, useMediaQuery } from "@/components/ui/use-media-query";

const CanvasClient = dynamic(() => import("@/components/canvas/CanvasClient").then((module) => module.CanvasClient), { ssr: false });

/**
 * 画布需要拖动节点并同时看到两侧面板，手机上先说明情况，不直接加载。
 * 打开过就不再换回说明页：窗口变窄、平板转成横屏时，写到一半的提示词还在画布里。
 */
export function CanvasGate() {
  const isPhone = useMediaQuery(phoneLayout);
  const [opened, setOpened] = useState(false);
  useEffect(() => {
    if (!window.matchMedia(phoneLayout).matches) {
      setOpened(true); // 不能看 isPhone：手机上刚打开页面的那一刻它也是 false
    }
  }, [isPhone]);
  if (!isPhone || opened) {
    return <CanvasClient />;
  }
  return (
    <section className="canvas-notice">
      <h1>画布适合在大屏幕上使用</h1>
      <p>画布需要拖动节点、连线，并同时查看素材和参数。请在电脑或平板上打开，画布内容会自动同步。</p>
      <Link className="button primary" href="/">去生成工作台</Link>
      <button className="button subtle" type="button" onClick={() => setOpened(true)}>仍要在手机上打开</button>
    </section>
  );
}
