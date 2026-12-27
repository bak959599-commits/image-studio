"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import Link from "next/link";
import { apiFile, copyTextToClipboard, isUncertain } from "@/components/client-api";
import { reportFailure } from "@/components/session";
import { DialogNote } from "@/components/ui/DialogNote";
import { CloseByButtonOnly, Drawer } from "@/components/ui/Drawer";
import { defaultChoice, exportBody, previewOf, readExport, scopeText, unusableFilter, unusableText } from "./export";
import type { ExportChoice, ExportedFile, ExportSource } from "./export";

/** start：打开后立即导出，download 取到后直接存成文件；不给时先让管理员选格式和范围 */
export interface ExportRequest {
  source: ExportSource;
  start?: "copy" | "download";
}

/** 导出卡密，之后复制或下载。导出的同时服务端就记为“已交出”，因此没有存下来时只能重新下载这一次，不能再导出 */
export function ExportDialog({ request, onClose }: { request: ExportRequest | null; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <Drawer center open={request !== null} locked={busy} title="导出卡密" onClose={onClose}>
      {request ? <ExportSteps request={request} busy={busy} setBusy={setBusy} onClose={onClose} /> : null}
    </Drawer>
  );
}

function save({ content, fileName, format }: ExportedFile): void {
  const url = URL.createObjectURL(new Blob([content], { type: `${format === "csv" ? "text/csv" : "text/plain"};charset=utf-8` }));
  const link = document.createElement("a");
  link.href = url;
  link.download = fileName;
  document.body.append(link);
  link.click();
  link.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 60_000);
}

function ExportSteps({ request: { source, start }, busy, setBusy, onClose }: { request: ExportRequest; busy: boolean; setBusy: (busy: boolean) => void; onClose: () => void }) {
  const [choice, setChoice] = useState<ExportChoice>(defaultChoice);
  const [file, setFile] = useState<ExportedFile | null>(null);
  const [problem, setProblem] = useState<{ text: string; lost: boolean } | null>(null);
  const [copied, setCopied] = useState("");
  const started = useRef(false);

  const run = useCallback(
    async (target: ExportSource, wanted: ExportChoice, download: boolean): Promise<void> => {
      setBusy(true);
      setProblem(null);
      setCopied("");
      try {
        const got = await readExport(await apiFile("/api/admin/redeem/codes/export", exportBody(target, wanted)), wanted.format);
        setFile(got);
        if (download) {
          save(got);
        }
      } catch (caught) {
        const lost = isUncertain(caught);
        setProblem({ lost, text: lost ? "没有收到文件，但服务器可能已经把这些卡密记为“已交出”。请到“操作记录”里找到刚才那次导出，点“重新下载”。" : reportFailure(caught, "没有导出卡密") });
      } finally {
        setBusy(false);
      }
    },
    [setBusy],
  );

  useEffect(() => {
    if (start && !started.current) {
      started.current = true;
      void run(source, defaultChoice, start === "download");
    }
  }, [run, source, start]);

  const note = problem ? (
    <DialogNote tone="error" note={problem.text}>
      {problem.text}
      {problem.lost ? <><CloseByButtonOnly /><p><Link href="/admin/redeem/logs?action=exported">打开操作记录</Link></p></> : null}
    </DialogNote>
  ) : null;

  if (file) {
    const preview = previewOf(file.content);
    return (
      <div className="form-stack">
        <CloseByButtonOnly />
        <p className="dialog-text"><strong>已导出 {file.count} 张</strong>，已经记为“已交出”，之后默认不会再次导出。</p>
        {file.skipped > 0 ? <p className="action-message warning">那次导出的卡密中有 {file.skipped} 张已经兑换、停用、作废、过期或删除，没有包括。</p> : null}
        <textarea className="textarea card-text" aria-label="导出的卡密" readOnly rows={Math.min(10, Math.max(2, file.count))} value={preview.text} onFocus={(event) => event.target.select()} />
        {preview.cut ? <p className="field-hint">这里只显示前面一部分，复制和下载都是全部。</p> : null}
        {copied ? <DialogNote tone={copied === "已复制" ? "success" : "error"} note={copied} /> : null}
        {note}
        <div className="link-row">
          <button className="button subtle" type="button" disabled={busy} onClick={() => void run({ kind: "again", exportId: file.exportId, label: source.label }, choice, true)}>没有保存成功？重新下载</button>
          <span className="field-hint">重新下载的是同一批卡密，已经贴进发卡网的不要再贴一次。</span>
        </div>
        <div className="dialog-actions">
          <button className="button" type="button" onClick={onClose} disabled={busy}>完成</button>
          <button className="button" type="button" onClick={() => save(file)} disabled={busy}>下载{file.format === "csv" ? "表格" : "文本"}</button>
          <button className="button primary" type="button" disabled={busy} onClick={() => copyTextToClipboard(file.content.replace(/^\uFEFF/, "").trimEnd()).then(() => setCopied("已复制"), () => setCopied("浏览器不允许自动复制，请长按上面的卡密选择复制，或者下载。"))}>复制全部</button>
        </div>
      </div>
    );
  }

  if (start && !problem) {
    return <p className="dialog-text" role="status">正在导出卡密…</p>;
  }

  const wide = source.kind === "filter" || source.kind === "batch";
  const picked = source.kind === "ids" ? source.codes.filter(({ status }) => choice.withAll || status === "active") : [];
  const unusable = source.kind === "ids" ? unusableText(source.codes) : "";
  const filtered = unusableFilter(source);
  const alreadyOut = picked.filter(({ isOut }) => isOut).length;
  const risky = choice.withExported || alreadyOut > 0 || (source.kind === "filter" && source.filters.exported === "yes");
  return (
    <form
      className="form-stack"
      onSubmit={(event) => {
        event.preventDefault();
        void run(source, choice, false);
      }}
    >
      <p className="dialog-text">{source.label}</p>
      <div className="choice-list" role="radiogroup" aria-label="格式">
        {([["text", "只要卡密", "每行一张，直接贴进发卡网的库存。"], ["csv", "表格（CSV）", "有“卡密,积分,状态”三列。纯数字的长卡密在 Excel 里会丢掉后几位，贴进发卡网请用上面那种。"]] as const).map(([format, name, meaning]) => (
          <label className="choice" key={format}>
            <input type="radio" name="format" checked={choice.format === format} disabled={busy} onChange={() => setChoice({ ...choice, format })} />
            <strong>{name}</strong>
            <small>{meaning}</small>
          </label>
        ))}
      </div>
      {wide ? <p className="field-hint" role="status">{scopeText(source, choice)}</p> : null}
      {wide && !(source.kind === "filter" && source.filters.exported) ? (
        <label className="check-row"><input type="checkbox" checked={choice.withExported} disabled={busy} onChange={(event) => setChoice({ ...choice, withExported: event.target.checked })} /><span>包括已经交出过的</span></label>
      ) : null}
      {(wide && !(source.kind === "filter" && source.filters.status)) || source.kind === "again" ? (
        <label className="check-row"><input type="checkbox" checked={choice.withAll} disabled={busy} onChange={(event) => setChoice({ ...choice, withAll: event.target.checked })} /><span>包括已兑换、停用、作废和过期的</span></label>
      ) : null}
      {unusable || filtered ? (
        <>
          <p className="action-message warning">{filtered ? `现在筛选的是${filtered}的卡密，买家兑换不了，不要贴进发卡网。` : `选中的里面有 ${unusable}，买家兑换不了，默认不导出。`}</p>
          <label className="check-row"><input type="checkbox" checked={choice.withAll} disabled={busy} onChange={(event) => setChoice({ ...choice, withAll: event.target.checked })} /><span>我知道它们不能兑换，仍然{filtered ? "" : "一起"}导出</span></label>
        </>
      ) : null}
      {source.kind !== "ids" && !filtered && choice.withAll ? <p className="action-message warning">已兑换、停用、作废和过期的，买家兑换不了，不要贴进发卡网。</p> : null}
      {risky ? <p className="action-message warning">{alreadyOut > 0 ? `其中 ${alreadyOut} 张已经交出过。` : ""}交出过的可能已经卖出，重复上架会让两个买家拿到同一张。</p> : null}
      {source.kind === "again" ? <p className="action-message info">重新下载的是同一批卡密，已经贴进发卡网的不要再贴一次。</p> : null}
      {note}
      <div className="dialog-actions">
        <button className="button" type="button" onClick={onClose} disabled={busy}>取消</button>
        <button className="button primary" type="submit" disabled={busy || (source.kind === "ids" && picked.length === 0) || (filtered !== "" && !choice.withAll)}>{busy ? "正在导出…" : source.kind === "ids" ? `导出 ${picked.length} 张` : "导出卡密"}</button>
      </div>
    </form>
  );
}
