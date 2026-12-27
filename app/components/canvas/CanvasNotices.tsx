"use client";

import { X } from "lucide-react";
import clsx from "clsx";
import { Component, useEffect, useRef, useState } from "react";
import type { ReactNode } from "react";
import { loadCanvas } from "./canvas-api";
import { canvasFormat } from "./document";
import { ConfirmButton } from "./guarded-click";
import { problemText } from "./problem-text";
import type { SaveStatus } from "./saver";
import type { CanvasNotice } from "./session";

const clock = new Intl.DateTimeFormat("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

interface SaveBannerProps {
  save: SaveStatus;
  /** 查任务时发现登录过期了 */
  signedOut: boolean;
  resolving: boolean;
  onResolve: (choice: "latest" | "mine" | "both") => void;
  onRetry: () => void;
  /** 去掉看不懂的内容，继续用 */
  onAcceptSkipped: () => void;
  /** 放弃这里的内容，重新读取当前账号的画布 */
  onReopen: () => void;
}

/** 要再点一次才执行的操作 */
interface Risky {
  warning: string;
  confirm: string;
  run: () => void;
}

/** 没有保存上的时候，画布上方一直显示原因和办法，处理好了才消失 */
export function SaveBanner({ onAcceptSkipped, onReopen, onResolve, onRetry, resolving, save, signedOut }: SaveBannerProps) {
  const [risky, setRisky] = useState<Risky | null>(null);
  const [shownFor, setShownFor] = useState(save.state);
  if (shownFor !== save.state) {
    setShownFor(save.state); // 情况变了，没确认的操作作废
    setRisky(null);
  }
  if (risky) {
    return (
      <Banner text={risky.warning}>
        <ConfirmButton className="button danger" disabled={resolving} onConfirm={() => { setRisky(null); risky.run(); }}>{risky.confirm}</ConfirmButton>
        <button className="button subtle" type="button" onClick={() => setRisky(null)}>返回</button>
      </Banner>
    );
  }
  if (save.state === "conflict") {
    const { format, updatedAt } = save.current;
    if (format !== null && format > canvasFormat) {
      return (
        <Banner text="画布已被更新版本的页面保存过，这里的改动还没有保存。请刷新页面后再编辑。">
          <button className="button" type="button" onClick={() => window.location.reload()}>刷新页面</button>
        </Banner>
      );
    }
    return (
      <Banner text={`画布已在别处更新${updatedAt ? `（${clock.format(new Date(updatedAt))}）` : ""}，这里的改动还没有保存。请选择怎么处理：`}>
        <button className="button" type="button" disabled={resolving} title="以别处的内容为准，把这里不一样的页面作为副本加进去" onClick={() => onResolve("both")}>两份都留</button>
        <button className="button subtle" type="button" disabled={resolving} onClick={() => setRisky({ warning: "载入最新内容后，这里没有保存的改动会丢掉，不能恢复。", confirm: "确定载入最新", run: () => onResolve("latest") })}>载入最新</button>
        <button className="button subtle" type="button" disabled={resolving} onClick={() => setRisky({ warning: "用这里的内容覆盖后，别处的改动会丢掉，不能恢复。", confirm: "确定覆盖", run: () => onResolve("mine") })}>用这里的覆盖</button>
      </Banner>
    );
  }
  if (save.state === "otherAccount") {
    return (
      <Banner text="当前登录的账号已经换了，这里的内容属于原来的账号，没有保存。请在新标签页登录回原来的账号，再回来继续。">
        <a className="button" href="/login" target="_blank" rel="noopener">打开登录页</a>
        <button className="button subtle" type="button" onClick={onRetry}>已换回来，继续保存</button>
        <button className="button subtle" type="button" onClick={() => setRisky({ warning: "这里没有保存的内容会丢掉，然后打开当前账号的画布。", confirm: "放弃这里的内容", run: onReopen })}>放弃，打开当前账号的画布</button>
      </Banner>
    );
  }
  if (save.state === "signedOut" || signedOut) {
    return (
      <Banner text={save.state === "saved" ? "登录已过期。请在新标签页登录，回来后会接着更新任务和保存。" : "登录已过期，这里的内容还没有保存。请在新标签页登录，回来后会接着保存。先不要关闭或刷新这个页面。"}>
        <a className="button" href="/login" target="_blank" rel="noopener">在新标签页登录</a>
        <button className="button subtle" type="button" onClick={onRetry}>已登录，现在保存</button>
      </Banner>
    );
  }
  if (save.state === "held") {
    return (
      <Banner text={`${save.message}。已保存的内容没有改动；在你确认之前，这里的改动也不会保存。`}>
        <button className="button subtle" type="button" onClick={() => setRisky({ warning: "看不懂的内容会从画布里永久去掉，不能恢复。", confirm: "去掉它们，继续使用", run: onAcceptSkipped })}>去掉看不懂的内容，继续使用</button>
      </Banner>
    );
  }
  if (save.state === "retrying") {
    return (
      <Banner text={`改动还没有保存：${save.message}。正在自动重试，先不要关闭页面。`}>
        <button className="button subtle" type="button" onClick={onRetry}>现在重试</button>
      </Banner>
    );
  }
  if (save.state === "rejected") {
    return (
      <Banner text={`改动没有保存：${save.message}`}>
        <button className="button subtle" type="button" onClick={onRetry}>再试一次</button>
      </Banner>
    );
  }
  if (save.state === "stopped") {
    return (
      <Banner text={save.message}>
        <button className="button" type="button" onClick={() => window.location.reload()}>刷新页面</button>
      </Banner>
    );
  }
  return null;
}

/** 整页能滚动时，人可能在很下面写提示词，看不到画布上方。这时在窗口顶上留一句，点了就回来 */
function Banner({ children, text }: { children: ReactNode; text: string }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [away, setAway] = useState(false);
  useEffect(() => {
    const watcher = new IntersectionObserver((entries) => setAway(entries[entries.length - 1].intersectionRatio < 0.5), { rootMargin: "-56px 0px 0px", threshold: [0, 0.5] }); // 上面 56 像素可能被页头盖着
    if (ref.current) {
      watcher.observe(ref.current);
    }
    return () => watcher.disconnect();
  }, []);
  return (
    <div ref={ref} className="canvas-banner nokey" role="alert">
      <p>{text}</p>
      <div>{children}</div>
      {away ? (
        <button className="canvas-banner-away" type="button" onClick={() => ref.current?.scrollIntoView({ block: "center" })}>
          <span>{text.split(/[：。]/)[0]}</span>
          <strong>去处理</strong>
        </button>
      ) : null}
    </div>
  );
}

interface CanvasToastProps {
  /** 成功提示，过几秒自动收起 */
  flash: string;
  /** 一直显示到用户关掉 */
  notice: CanvasNotice | null;
  trouble: boolean;
  onClose: () => void;
  onStopTask: (taskId: string) => void;
}

/** 浮动提示。成功提示和要用户处理的提示分两条，互不顶替 */
export function CanvasToasts({ flash, notice, onClose, onStopTask, trouble }: CanvasToastProps) {
  const stopTaskId = notice?.stopTaskId;
  return (
    <div className="canvas-toasts nokey" role="status" aria-live="polite">
      {flash ? <div className="toast-line canvas-toast">{flash}</div> : null}
      {notice ? (
        <div className={clsx("toast-line canvas-toast closable", notice.tone === "error" && "error")}>
          <span>{notice.text}</span>
          {stopTaskId ? <button className="button subtle" type="button" onClick={() => onStopTask(stopTaskId)}>停止这个任务</button> : null}
          <button className="icon-button" type="button" aria-label="关闭提示" onClick={onClose}><X size={15} aria-hidden="true" /></button>
        </div>
      ) : null}
      {trouble ? <div className="toast-line canvas-toast error">暂时连不上服务器，正在重试…</div> : null}
    </div>
  );
}

interface CanvasProblemProps {
  title: string;
  detail: string;
  /** 主要的办法 */
  children?: ReactNode;
  /** 放弃原来的内容，从空白画布开始；不给就没有这个选项 */
  startOver?: { label: string; run: () => void };
}

/** 画布打不开或出错时的说明。总有能走通的办法：重试、把原来的内容下载下来、放弃它重新开始 */
export function CanvasProblem({ children, detail, startOver, title }: CanvasProblemProps) {
  const [confirming, setConfirming] = useState(false);
  const [message, setMessage] = useState("");
  const download = (): void => {
    setMessage("");
    downloadStoredCanvas().catch((caught: unknown) => setMessage(problemText(caught, "没有下载成功")));
  };
  return (
    <div className="canvas-loading">
      <div className="canvas-problem">
        <strong>{title}</strong>
        <p>{confirming ? "放弃后，第一次保存新画布时会盖掉原来的内容，不能恢复。需要的话请先下载一份。" : detail}</p>
        <div>
          {confirming && startOver ? (
            <>
              <ConfirmButton className="button danger" onConfirm={startOver.run}>确定放弃</ConfirmButton>
              <button className="button subtle" type="button" onClick={() => setConfirming(false)}>返回</button>
            </>
          ) : (
            <>
              {children}
              {startOver ? <button className="button subtle" type="button" onClick={() => setConfirming(true)}>{startOver.label}</button> : null}
            </>
          )}
          <button className="button subtle" type="button" onClick={download}>下载原来的内容</button>
        </div>
        {message ? <p className="error-text" role="alert">{message}</p> : null}
      </div>
    </div>
  );
}

/** 服务器上存着的内容，原样存成文件 */
async function downloadStoredCanvas(): Promise<void> {
  const { snapshot, updatedAt } = await loadCanvas();
  const url = URL.createObjectURL(new Blob([JSON.stringify(snapshot)], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = `canvas-${(updatedAt ?? new Date().toISOString()).slice(0, 10)}.json`;
  anchor.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

interface CanvasBoundaryProps {
  children: ReactNode;
  onCrash: () => void;
  onReopen: () => void;
  onStartOver: () => void;
}

/** 画布显示出错时不保存那一刻的内容。React 先调用 componentDidCatch，再清理出错的部分，所以来得及在离开前停掉保存 */
export class CanvasBoundary extends Component<CanvasBoundaryProps, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(): void {
    this.props.onCrash();
  }

  private recover = (): void => this.setState({ failed: false });

  render(): ReactNode {
    if (!this.state.failed) {
      return this.props.children;
    }
    const { onReopen, onStartOver } = this.props;
    return (
      <CanvasProblem
        title="画布出错了"
        detail="已停止保存，服务器上存着的内容没有被改动。可以重新打开；如果每次打开都出错，可以先下载原来的内容，再放弃这张画布重新开始。"
        startOver={{ label: "放弃这张画布，重新开始", run: () => { onStartOver(); this.recover(); } }}
      >
        <button className="button primary" type="button" onClick={() => { onReopen(); this.recover(); }}>重新打开画布</button>
      </CanvasProblem>
    );
  }
}
