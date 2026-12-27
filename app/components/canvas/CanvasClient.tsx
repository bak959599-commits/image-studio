"use client";

import { Eraser, Loader2, LocateFixed, Square, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { DragEvent } from "react";
import { useAccount } from "@/components/account-context";
import { FeedbackProvider } from "@/components/action-feedback";
import { apiJson, copyTextToClipboard } from "@/components/client-api";
import { useAutoDismiss } from "@/components/ui/use-auto-dismiss";
import { useMediaQuery } from "@/components/ui/use-media-query";
import type { PublicImage } from "@/lib/types";
import { AssetPanel } from "./AssetPanel";
import { saveCanvasOnExit } from "./canvas-api";
import { CanvasViewContext } from "./canvas-context";
import { CanvasBoundary, CanvasProblem, CanvasToasts, SaveBanner } from "./CanvasNotices";
import { CanvasStage } from "./CanvasStage";
import type { PointerMode } from "./CanvasStage";
import { CanvasMenu, CanvasTools, PageMenu, SelectionBar } from "./CanvasTools";
import { CanvasCommands } from "./commands";
import type { ImageNode } from "./document";
import { acceptDrag, blockStrayFiles, libraryDragType } from "./drag-drop";
import { GeneratePanel } from "./GeneratePanel";
import { changePage, createRun, sizeOfImage } from "./operations";
import type { Point } from "./operations";
import { canvasOverview, sameReferences, selectedReferences, selectedTask } from "./references";
import type { CanvasReference, SelectedTask } from "./references";
import { useCanvasGeneration } from "./use-canvas-generation";
import { useCanvasKeys } from "./use-canvas-keys";
import { createIdleSession, useCanvasSession, useLeaveGuard } from "./use-canvas-session";
import type { OpeningCanvas } from "./use-canvas-session";
import { problemText } from "./problem-text";
import { TaskPanel, WorkflowPanel } from "./WorkflowPanel";

const maxFilesAtOnce = 8;

export function CanvasClient() {
  const { refreshAccount, user } = useAccount();
  const opening = useCanvasSession(user?.id, refreshAccount);
  const [idle] = useState(createIdleSession);
  const session = opening.session ?? idle;
  const commands = useMemo(() => new CanvasCommands(session), [session]);
  return (
    <CanvasBoundary onCrash={() => session.crash()} onReopen={opening.reopen} onStartOver={opening.startOver}>
      <CanvasWorkspace commands={commands} opening={opening} />
    </CanvasBoundary>
  );
}

function CanvasWorkspace({ commands, opening }: { commands: CanvasCommands; opening: OpeningCanvas }) {
  const { session } = commands;
  const { store } = session;
  const ready = opening.session !== null;
  const { refreshAccount, user } = useAccount();
  const { fresh, pageId, pages, selection } = useSyncExternalStore(store.subscribe, store.get, store.get);
  const { flash, notice, resolving, save, signedOut, tasks, trouble } = useSyncExternalStore(session.subscribe, session.get, session.get);
  const page = pages.find((item) => item.id === pageId) ?? pages[0];

  const touch = useMediaQuery("(pointer: coarse)");
  const [chosenPointer, setChosenPointer] = useState<PointerMode | null>(null);
  const pointerMode = chosenPointer ?? (touch ? "pan" : "select");
  const [menuAt, setMenuAt] = useState<Point | null>(null);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [guideClosed, setGuideClosed] = useState(false);
  const [uploading, setUploading] = useState(false);
  const stageRef = useRef<HTMLDivElement | null>(null);

  const [images, setImages] = useState<PublicImage[]>([]);
  const [loadingImages, setLoadingImages] = useState(false);
  const [imagesError, setImagesError] = useState("");
  const refreshImages = useCallback(async () => {
    setLoadingImages(true);
    try {
      setImages((await apiJson<{ images: PublicImage[] }>("/api/images?pageSize=60")).images);
      setImagesError("");
    } catch (caught) {
      setImagesError(problemText(caught, "历史素材没有加载出来"));
    } finally {
      setLoadingImages(false);
    }
  }, []);

  useEffect(() => void refreshImages(), [refreshImages]);

  useEffect(() => {
    if (!ready) {
      return;
    }
    session.attach({ refreshAccount, refreshImages: () => void refreshImages() });
    return () => session.detach();
  }, [ready, refreshAccount, refreshImages, session]);

  // 画布开着的时候登录的账号变了。刚打开时不比：页头的账号可能还是旧的，读到的画布才是现在登录的人的
  const lastUserId = useRef(user?.id);
  useEffect(() => {
    if (user?.id !== lastUserId.current) {
      lastUserId.current = user?.id;
      session.checkAccount(user?.id);
    }
  }, [session, user?.id]);

  useEffect(() => {
    const onHide = (): void => {
      const left = session.leftover();
      if (left) {
        saveCanvasOnExit(left);
      }
    };
    // 可能刚在别的标签页登录回来。内容过大之类被拒绝的，再传一遍也一样
    const onVisible = (): void => {
      if (document.visibilityState === "visible" && session.get().save.state !== "rejected") {
        session.retrySave();
      }
    };
    window.addEventListener("pagehide", onHide);
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      window.removeEventListener("pagehide", onHide);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [session]);

  useLeaveGuard(session);
  useEffect(() => blockStrayFiles(), []);

  // 选中的参考图没变就沿用上一次的结果，改别的内容时面板不用重新计算报价
  const lastReferences = useRef<CanvasReference[]>([]);
  const references = useMemo(() => {
    const next = selectedReferences(page, selection, fresh);
    if (!sameReferences(lastReferences.current, next)) {
      lastReferences.current = next;
    }
    return lastReferences.current;
  }, [fresh, page, selection]);
  const overview = useMemo(() => canvasOverview(page), [page]);
  const task = useMemo(() => selectedTask(page, selection), [page, selection]);
  const generation = useCanvasGeneration(commands, ready, references, ready ? session.refusal : null);
  const { applySettings, form } = generation;

  const clearNotice = useCallback(() => session.notify(null), [session]);
  const clearFlash = useCallback(() => session.say(""), [session]);
  useAutoDismiss(flash, clearFlash);
  const tell = useCallback((text: string) => session.say(text), [session]);
  const warn = useCallback((text: string) => session.notify({ tone: "error", text }), [session]);

  const addFiles = useCallback(async (files: File[], at?: Point): Promise<void> => {
    const chosen = files.filter((file) => file.type.startsWith("image/"));
    if (!ready || chosen.length === 0) {
      if (files.length > 0) {
        warn(ready ? "请上传 PNG、JPG 或 WEBP 图片" : "画布还没有准备好");
      }
      return;
    }
    setUploading(true);
    try {
      commands.center(); // 上传完时可能已经离开画布，先记下现在看着哪里
      await session.track((async () => {
        for (const [index, file] of chosen.slice(0, maxFilesAtOnce).entries()) {
          const [dimensions, uploaded] = await Promise.all([readImageSize(file), session.upload(file)]);
          commands.addUploadedImage({ ...uploaded, ...dimensions, name: file.name }, at && { x: at.x + index * 32, y: at.y + index * 32 });
        }
      })());
      tell(chosen.length > maxFilesAtOnce ? `一次最多 ${maxFilesAtOnce} 张，已加入前 ${maxFilesAtOnce} 张` : `已加入 ${chosen.length} 张图片到画布`);
    } catch (caught) {
      warn(problemText(caught, "图片没有加入画布"));
    } finally {
      setUploading(false);
    }
  }, [commands, ready, session, tell, warn]);

  const addNote = useCallback(() => {
    if (ready) {
      setEditingId(commands.addNote());
    }
  }, [commands, ready]);
  const pasteFiles = useCallback((files: File[]) => void addFiles(files), [addFiles]);
  useCanvasKeys(commands, ready, { onAddNote: addNote, onPasteFiles: pasteFiles, onPointerMode: setChosenPointer });

  function handleDrop(event: DragEvent): void {
    if (!acceptDrag(event.nativeEvent)) {
      return;
    }
    const data = event.dataTransfer;
    const at = commands.flow?.screenToFlowPosition({ x: event.clientX, y: event.clientY });
    const image = images.find((item) => item.id === data.getData(libraryDragType));
    if (image) {
      commands.addGeneratedImage(image, at);
    } else {
      void addFiles(Array.from(data.files), at);
    }
  }

  const nodeOfImage = (imageId: string): ImageNode | undefined => page.nodes.find((node): node is ImageNode => node.kind === "image" && node.imageId === imageId);

  function addFromLibrary(image: PublicImage): void {
    if (!ready) {
      warn("画布还没有准备好");
      return;
    }
    commands.addGeneratedImage(image);
    tell("图片已加入画布。");
  }

  function locate(image: PublicImage): void {
    const node = nodeOfImage(image.id);
    if (node) {
      commands.showNode(node.id);
    } else {
      addFromLibrary(image);
    }
  }

  function useAsReference(image: PublicImage): void {
    if (!ready) {
      warn("画布还没有准备好");
      return;
    }
    const nodeId = nodeOfImage(image.id)?.id ?? commands.addGeneratedImage(image);
    commands.showNode(nodeId);
    form.setPrompt(image.prompt);
    form.chooseMode("image_to_image");
    form.setSize(sizeOfImage({ pixelWidth: image.pixelWidth ?? image.width, pixelHeight: image.pixelHeight ?? image.height }));
  }

  async function copyPrompt(prompt: string): Promise<void> {
    try {
      await copyTextToClipboard(prompt);
      tell("Prompt 已复制。");
    } catch {
      warn("浏览器不允许自动复制，请选中文字后手动复制。");
    }
  }

  function branchFrom(selected: SelectedTask): void {
    store.select(selected.results.map((reference) => reference.nodeId));
    applySettings(selected);
    tell("已选中此节点结果。改写 Prompt 后即可生成下一条分支。");
  }

  function reuse(selected: SelectedTask): void {
    applySettings(selected);
    store.select(selected.incoming.length > 0 ? selected.incoming.map((reference) => reference.nodeId) : []);
    tell("已复用该节点的 Prompt、模型、尺寸、数量和参考图。");
  }

  function insertExample(): void {
    const run = createRun(page, {
      prompt: "上传一张产品图，选中它作为参考，再生成 4 张小红书封面变体。每次生成都会形成一个任务节点，右侧是结果组。",
      title: "示例：参考图生成系列变体", mode: "image_to_image", size: "xhs_cover_3_4", resolution: "auto", quality: "", quantity: 4,
      modelId: null, modelName: "", referenceIds: [], status: "draft",
    }, commands.center());
    store.edit((current) => changePage(current, page.id, () => run.page));
    store.select([run.nodeId]);
    commands.show(run.box);
    tell("已插入示例工作流。你可以替换 Prompt 或上传图片后继续生成。");
  }

  function clearPage(): void {
    const locked = page.nodes.some((node) => node.locked);
    if (!session.remove(page.nodes.map((node) => node.id))) {
      tell(locked ? "本页已清空，锁定的内容留下了。可以撤销。" : "本页已清空，可以撤销。");
    }
  }

  const view = useMemo(() => ({ session, editingId, setEditingId }), [editingId, session]);
  const fromTask = references.some((reference) => reference.via === "task");
  const running = tasks.length;

  return (
    <FeedbackProvider value={generation.feedback}>
      <section className="canvas-workspace">
        <AssetPanel
          save={ready ? save : null}
          images={images}
          loading={loadingImages}
          error={imagesError}
          onRefresh={() => void refreshImages()}
          onUpload={(files) => void addFiles(files)}
          onAdd={addFromLibrary}
          onLocate={locate}
          onReference={useAsReference}
          onCopyPrompt={(prompt) => void copyPrompt(prompt)}
          onDownload={(image) => downloadImages([{ url: image.url, name: `canvas-${image.createdAt.slice(0, 10)}-${image.id}` }])}
        />

        <div className="canvas-stage-shell">
          <div className="canvas-stage-toolbar nokey">
            <div className="canvas-toolbar-group">
              <span className="canvas-toolbar-pill">
                <Square size={14} aria-hidden="true" />
                {references.length > 0 ? (fromTask ? `已从节点找到 ${references.length} 张结果图` : `已选 ${references.length} 张参考图`) : "选中图片或任务节点可继续生成"}
              </span>
              {running > 0 ? (
                <span className="canvas-toolbar-pill active">
                  <Loader2 size={14} aria-hidden="true" />
                  {running} 个任务进行中
                </span>
              ) : null}
            </div>
            <div className="canvas-toolbar-group">
              <button className="button subtle" type="button" disabled={!ready} onClick={commands.fit}><LocateFixed size={15} aria-hidden="true" />适配画布</button>
              <button className="button subtle" type="button" disabled={!ready || page.nodes.length === 0} onClick={clearPage}><Eraser size={15} aria-hidden="true" />清空本页</button>
            </div>
          </div>

          {ready ? (
            <SaveBanner
              save={save}
              signedOut={signedOut}
              resolving={resolving}
              onResolve={(choice) => void session.resolveConflict(choice)}
              onRetry={() => { session.retrySave(); tell("正在重试…"); }}
              onAcceptSkipped={() => session.acceptSkipped()}
              onReopen={opening.reopen}
            />
          ) : null}

          {/* 拖放接在这一层，盖在画布上的引导卡和工具条上也能放 */}
          <div className="canvas-stage" ref={stageRef} onDragOver={(event) => void acceptDrag(event.nativeEvent)} onDrop={handleDrop}>
            {ready ? (
              <CanvasBoundary onCrash={() => session.crash()} onReopen={opening.reopen} onStartOver={opening.startOver}>
                <CanvasViewContext.Provider value={view}>
                  <CanvasStage
                    key={page.id}
                    commands={commands}
                    pointerMode={pointerMode}
                    touch={touch}
                    onEditNode={setEditingId}
                    onMenu={({ clientX, clientY }) => {
                      const rect = stageRef.current?.getBoundingClientRect();
                      setMenuAt(rect ? { x: clientX - rect.left, y: clientY - rect.top } : null);
                    }}
                  />
                </CanvasViewContext.Provider>
                <PageMenu commands={commands} />
                <SelectionBar commands={commands} onDownload={downloadNodes} />
                <CanvasTools commands={commands} pointerMode={pointerMode} onPointerMode={setChosenPointer} onAddNote={addNote} />
                {menuAt ? <CanvasMenu key={`${menuAt.x},${menuAt.y}`} commands={commands} at={menuAt} onClose={() => setMenuAt(null)} onDownload={downloadNodes} onAddNote={addNote} /> : null}
                {page.nodes.length === 0 && pages.length === 1 && !guideClosed ? <EmptyGuide onClose={() => setGuideClosed(true)} onExample={insertExample} /> : null}
              </CanvasBoundary>
            ) : (
              <OpeningState opening={opening} />
            )}
          </div>
        </div>

        <aside className="canvas-generate-panel nokey">
          <GeneratePanel generation={generation} references={references} uploading={uploading} onShowReference={(nodeId) => commands.showNode(nodeId)} />
          <WorkflowPanel
            overview={overview}
            task={task}
            references={references}
            busy={uploading || generation.busy}
            refusal={generation.refusal}
            onReuse={reuse}
            onBranch={branchFrom}
            onRerun={(selected) => void generation.rerun(selected)}
            onUseOnly={(reference) => commands.showNode(reference.nodeId)}
          />
          <TaskPanel tasks={tasks} trouble={trouble} onStop={(taskId) => void session.stopTask(taskId)} />
        </aside>

        <CanvasToasts flash={flash} notice={notice} trouble={trouble && !signedOut} onClose={clearNotice} onStopTask={(taskId) => void session.stopTask(taskId)} />
      </section>
    </FeedbackProvider>
  );
}

const unreadableTexts = {
  old: { title: "这张画布是旧版本保存的，新画布打不开", detail: "已保存的内容没有改动。可以先不处理；确定不需要了，再放弃旧内容、新建画布。", action: "放弃旧内容，新建画布" },
  damaged: { title: "画布内容损坏，打不开", detail: "已保存的内容没有改动。可以先不处理并联系管理员；也可以放弃原来的内容，重新开始。", action: "放弃原来的内容，重新开始" },
  newer: { title: "这张画布需要更新的页面才能打开", detail: "它是用更新版本的页面保存的。请刷新页面；在那之前不会改动已保存的内容。", action: "" },
};

function OpeningState({ opening }: { opening: OpeningCanvas }) {
  if (opening.unreadable) {
    const { action, detail, title } = unreadableTexts[opening.unreadable];
    return (
      <CanvasProblem title={title} detail={detail} startOver={action ? { label: action, run: opening.startOver } : undefined}>
        {action ? null : <button className="button primary" type="button" onClick={() => window.location.reload()}>刷新页面</button>}
      </CanvasProblem>
    );
  }
  return (
    <div className="canvas-loading">
      <Loader2 size={20} aria-hidden="true" />
      {opening.problem || "正在加载画布..."}
    </div>
  );
}

function EmptyGuide({ onClose, onExample }: { onClose: () => void; onExample: () => void }) {
  return (
    <div className="canvas-empty-overlay">
      <div className="canvas-empty-guide">
        <button className="canvas-empty-close" type="button" onClick={onClose} title="关闭引导" aria-label="关闭引导">
          <X size={16} aria-hidden="true" />
        </button>
        <div className="canvas-empty-text">
          <span>可视化生图流程</span>
          <h2>把参考图、Prompt、生成结果放在一张流程图里</h2>
          <p>上传或从历史加入图片，选中图片作为参考，再点击生成。画布会自动创建任务节点、连接线和结果组，方便做系列图和变体对比。</p>
        </div>
        <div className="canvas-empty-actions">
          <button className="button primary" type="button" onClick={onExample}>插入示例流程</button>
          <button className="button subtle" type="button" onClick={() => document.getElementById("canvas-upload")?.click()}>上传参考图</button>
        </div>
      </div>
    </div>
  );
}

function readImageSize(file: File): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const url = URL.createObjectURL(file);
    const image = new Image();
    const finish = (): void => {
      URL.revokeObjectURL(url);
      resolve({ width: image.naturalWidth, height: image.naturalHeight });
    };
    image.onload = finish;
    image.onerror = finish;
    image.src = url;
  });
}

function downloadNodes(nodes: ImageNode[]): void {
  downloadImages(nodes.map((node) => ({ url: node.url, name: `canvas-${node.imageId}` })));
}

function downloadImages(files: Array<{ url: string; name: string }>): void {
  files.forEach(({ name, url }, index) => {
    // 一次触发很多个下载时，浏览器会丢掉一部分
    window.setTimeout(() => {
      const anchor = document.createElement("a");
      anchor.href = url;
      anchor.download = `${name}.png`;
      anchor.rel = "noopener";
      document.body.append(anchor);
      anchor.click();
      anchor.remove();
    }, index * 250);
  });
}
