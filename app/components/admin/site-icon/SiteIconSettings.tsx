"use client";

/* eslint-disable @next/next/no-img-element */
import { useEffect, useRef, useState } from "react";
import { useAccount } from "@/components/account-context";
import { ActionMessage, FeedbackProvider, useActionFeedback } from "@/components/action-feedback";
import { apiJson } from "@/components/client-api";
import { reportFailure } from "@/components/session";
import { siteIconFormats, siteIconLimits, siteIconTypes } from "@/lib/site-icon-types";
import type { SiteIcon } from "@/lib/site-icon-types";
import { squarePng } from "./icon-image";

const iconPath = "/api/admin/site-icon";
const [uploadAnchor, resetAnchor] = ["icon-upload", "icon-reset"];
/** 上传和恢复默认不能同时进行 */
const lock = "site-icon";

const pixels = (side: number): string => `${side}×${side}`;
const requirements = `支持 ${siteIconFormats}，建议用正方形、至少 ${pixels(siteIconLimits.suggestedSide)} 像素的图。上传时会自动缩小到 ${pixels(siteIconLimits.side)} 以内，不是正方形的四周补上透明边；处理之后不能超过 ${siteIconLimits.sizeText}。`;

/** “站点设置”里的站点图标。上传和恢复默认都马上生效，和页面上其他设置的保存无关 */
export function SiteIconSettings() {
  const { refreshSite, siteIconCustom, siteIconUrl } = useAccount();
  const { perform, state } = useActionFeedback();
  const fileInput = useRef<HTMLInputElement | null>(null);
  /** 刚换好的图标：答复里就有，不用等站点设置重新读完 */
  const [changed, setChanged] = useState<SiteIcon | null>(null);
  useEffect(() => setChanged(null), [siteIconUrl]);

  const { custom, url } = changed ?? { url: siteIconUrl, custom: siteIconCustom };
  const isUploading = state.pending.has(uploadAnchor);
  const isResetting = state.pending.has(resetAnchor);
  const busy = isUploading || isResetting;

  async function send(init: RequestInit, failure: string): Promise<void> {
    try {
      const { icon } = await apiJson<{ icon: SiteIcon }>(iconPath, init);
      setChanged(icon);
      refreshSite(); // 页头和标签页马上换成新的图标
    } catch (caught) {
      throw new Error(reportFailure(caught, failure, "没有收到结果，图标可能已经换了。请刷新页面看现在的图标。"));
    }
  }

  const upload = (file: File): Promise<void> =>
    perform(uploadAnchor, { pending: "正在处理并上传…", failure: "图标没有换成功", lock }, async () => {
      const body = new FormData();
      body.append("icon", await squarePng(file), "icon.png");
      await send({ method: "PUT", body }, "图标没有换成功");
      return "图标已经换好。别人已经打开的页面，要切回来或刷新之后才会换。";
    });

  const reset = (): Promise<void> =>
    perform(resetAnchor, { pending: "正在恢复…", failure: "没有恢复成功", lock }, async () => {
      await send({ method: "DELETE" }, "没有恢复成功");
      return "已经恢复成默认图标。";
    });

  return (
    <FeedbackProvider value={state}>
      <section className="panel admin-ops-panel" aria-labelledby="site-icon-title">
        <div className="panel-header">
          <div>
            <h2 id="site-icon-title">站点图标</h2>
            <p>显示在浏览器标签页、页头，以及把网站添加到手机主屏幕时。换了马上生效，不用再点“保存设置”。</p>
          </div>
        </div>
        <div className="panel-body form-stack">
          <div className="site-icon">
            {url ? (
              <div className="site-icon-previews">
                <figure><span className="on-light"><img src={url} alt="现在的站点图标" /></span><figcaption>浅色背景</figcaption></figure>
                <figure><span className="on-dark"><img src={url} alt="" /></span><figcaption>深色背景</figcaption></figure>
              </div>
            ) : null}
            <div className="site-icon-actions">
              <span>{custom ? "现在用的是你上传的图标。" : "现在用的是默认图标。"}</span>
              <div className="button-row">
                <button className="button" type="button" onClick={() => fileInput.current?.click()} disabled={busy}>
                  {isUploading ? "正在上传" : custom ? "更换图标" : "上传图标"}
                </button>
                {custom ? (
                  <button className="button danger" type="button" onClick={() => window.confirm("确定恢复成默认图标吗？你上传的图标会删掉，以后想用要重新上传。") && void reset()} disabled={busy}>
                    {isResetting ? "正在恢复" : "恢复默认图标"}
                  </button>
                ) : null}
              </div>
              <input
                ref={fileInput}
                type="file"
                accept={siteIconTypes.join(",")}
                hidden
                onChange={(event) => {
                  const file = event.target.files?.[0];
                  event.target.value = ""; // 允许再次选择同一个文件
                  if (file) {
                    void upload(file);
                  }
                }}
              />
            </div>
          </div>
          <ActionMessage anchor={uploadAnchor} />
          <ActionMessage anchor={resetAnchor} />
          <p className="field-hint">{requirements}</p>
        </div>
      </section>
    </FeedbackProvider>
  );
}
