import { getViewportForBounds } from "@xyflow/react";
import type { FitViewOptions, ReactFlowInstance, Viewport } from "@xyflow/react";
import type { PublicImage } from "@/lib/types";
import { createId, displaySize, emptyPage, maxCanvasPages, readNodesAndEdges, zoomRange } from "./document";
import type { FrameNode, ImageNode, NoteNode } from "./document";
import type { FlowEdge } from "./flow-edge";
import { frameTitleScale, pageBox, unionBox } from "./geometry";
import type { Box } from "./geometry";
import type { FlowNode } from "./nodes";
import {
  addNodes, addPage, alignNodes, centeredBox, changePage, copyNodes, generatedImageNode, groupNodes, lockNodes, nextPageName, pasteNodes,
  renamePage, reorderNodes, ungroupNodes, uploadedImageNode,
} from "./operations";
import type { Alignment, Fragment, Point } from "./operations";
import type { CanvasSession } from "./session";
import { wayBack } from "./way-back";
import type { Place } from "./way-back";

export type CanvasFlow = ReactFlowInstance<FlowNode, FlowEdge>;

const pasteShift = 32;
const animation = { duration: 220 };
/** 新分组框的标题那一块，页面上的大小 */
const frameTitle = { width: 72, height: 40 };
/** 浮在画布上、会盖住内容的东西 */
const overlays = ".canvas-pages, .canvas-tools, .canvas-selection-bar, .canvas-flow .react-flow__minimap";

type Padding = NonNullable<FitViewOptions["padding"]>;

/**
 * 适配画布时四周留多少：下面让开工具条（选中内容时有两排），上面让开页切换按钮。手机横屏时画布很矮，上面不留。
 * 触屏的按钮大一些，全面屏手机的工具条还要再往上让一点。
 */
function roomAround(hasSelection: boolean): Padding {
  const tools = window.matchMedia("(pointer: coarse)").matches ? 100 : 72;
  return { top: window.innerHeight < 500 ? "12px" : "56px", bottom: `${tools + (hasSelection ? 52 : 0)}px`, x: "8%" };
}
export const fitOptions = (hasSelection = false): { padding: Padding; maxZoom: number } => ({ padding: roomAround(hasSelection), maxZoom: 1 });

/** 工具条、右键菜单和快捷键共用的操作 */
export class CanvasCommands {
  /** 画布准备好以后由画布填上 */
  flow: CanvasFlow | null = null;
  stage: HTMLElement | null = null;
  /** 最近复制的内容，菜单里的“粘贴”用；快捷键走系统剪贴板 */
  private copied: Fragment | null = null;
  private pasted = 0;
  private added = 0;
  private lastCenter: Point = { x: 0, y: 0 };

  constructor(readonly session: CanvasSession) {}

  private get store() {
    return this.session.store;
  }

  private get chosen(): string[] {
    return [...this.store.get().selection];
  }

  private get hasSelection(): boolean {
    const { edgeId, selection } = this.store.get();
    return selection.size > 0 || edgeId !== null;
  }

  private edit(change: Parameters<typeof changePage>[2]): void {
    const { id } = this.store.page();
    this.store.edit((pages) => changePage(pages, id, change));
  }

  // ---------- 视角 ----------

  /** 视野中间，页面坐标 */
  center(): Point {
    const rect = this.stage?.getBoundingClientRect();
    if (this.flow && rect) {
      this.lastCenter = this.flow.screenToFlowPosition({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
    }
    return this.lastCenter; // 上传完时可能已经离开画布，放在离开前看着的地方
  }

  private isVisible(box: Box): boolean {
    const rect = this.stage?.getBoundingClientRect();
    if (!this.flow || !rect) {
      return true;
    }
    const start = this.flow.screenToFlowPosition({ x: rect.left, y: rect.top });
    const end = this.flow.screenToFlowPosition({ x: rect.right, y: rect.bottom });
    return box.x < end.x && box.x + box.width > start.x && box.y < end.y && box.y + box.height > start.y;
  }

  /** 让这一块完整显示出来，最多放大到原大小 */
  show(box: Box): { target: Viewport; arrived: Promise<unknown> } | null {
    const rect = this.stage?.getBoundingClientRect();
    if (!this.flow || !rect) {
      return null;
    }
    const target = getViewportForBounds(box, rect.width, rect.height, zoomRange.min, 1, roomAround(this.hasSelection));
    return { target, arrived: this.flow.setViewport(target, animation) };
  }

  /** 移到新的生成那里，返回“回到原处”的函数，规则见 way-back.ts */
  visit(box: Box): () => void {
    const from = this.place;
    const move = this.show(box);
    return from && move ? wayBack(from, move.target, move.arrived, () => this.place, (view) => void this.flow?.setViewport(view, animation)) : () => undefined;
  }

  private get place(): Place | null {
    return this.flow && { pageId: this.store.page().id, view: this.flow.getViewport() };
  }

  /** 新加的分组框要马上能改名和拖动。标题在视野外面，或被浮着的工具盖着时，把视角移到整个框 */
  private revealFrame(frameId: string): void {
    const area = this.stage?.getBoundingClientRect();
    const frame = this.store.page().nodes.find((node) => node.id === frameId);
    if (!this.flow || !area || !frame) {
      return;
    }
    const start = this.flow.flowToScreenPosition({ x: frame.x, y: frame.y });
    const scale = frameTitleScale(this.flow.getZoom());
    const end = this.flow.flowToScreenPosition({ x: frame.x + frameTitle.width * scale, y: frame.y + frameTitle.height * scale });
    const isInside = start.x >= area.left && start.y >= area.top && end.x <= area.right && end.y <= area.bottom;
    const isCovered = Array.from(document.querySelectorAll(overlays), (item) => item.getBoundingClientRect())
      .some((tool) => tool.left < end.x && tool.right > start.x && tool.top < end.y && tool.bottom > start.y);
    if (!isInside || isCovered) {
      this.show(frame);
    }
  }

  showNode(nodeId: string): void {
    const page = this.store.page();
    const node = page.nodes.find((item) => item.id === nodeId);
    if (node) {
      this.store.select([nodeId]);
      this.show(pageBox(page, node));
    }
  }

  fit = (): void => void this.flow?.fitView({ ...animation, ...fitOptions(this.hasSelection) });
  zoomIn = (): void => void this.flow?.zoomIn(animation);
  zoomOut = (): void => void this.flow?.zoomOut(animation);
  zoomTo100 = (): void => void this.flow?.zoomTo(1, animation);

  // ---------- 加内容 ----------

  addGeneratedImage(image: PublicImage, at?: Point): string {
    return this.addImage(at, displaySize(image.pixelWidth ?? image.width, image.pixelHeight ?? image.height), (box) => generatedImageNode(image, box));
  }

  addUploadedImage(input: Parameters<typeof uploadedImageNode>[0], at?: Point): string {
    return this.addImage(at, displaySize(input.width, input.height), (box) => uploadedImageNode(input, box));
  }

  private addImage(at: Point | undefined, size: { width: number; height: number }, create: (box: Box) => ImageNode): string {
    const node = create(centeredBox(at ?? this.center(), size, at ? 0 : this.added));
    this.added += at ? 0 : 1;
    this.edit((page) => addNodes(page, [node]));
    this.store.select([node.id]);
    return node.id;
  }

  /** 返回新便签的 id，接着就可以写字 */
  addNote(text = "", at?: Point): string {
    const node: NoteNode = { id: createId("node"), kind: "note", text, ...centeredBox(at ?? this.center(), { width: 240, height: 140 }, at ? 0 : this.added) };
    this.added += at ? 0 : 1;
    this.edit((page) => addNodes(page, [node]));
    this.store.select([node.id]);
    return node.id;
  }

  /** 有选中的就圈起来，没有就放一个空的 */
  addFrame = (): string => {
    const grouped = groupNodes(this.store.page(), this.chosen);
    if (grouped) {
      this.edit(() => grouped.page);
      this.store.select([grouped.frameId]);
      this.revealFrame(grouped.frameId);
      return grouped.frameId;
    }
    const node: FrameNode = { id: createId("node"), kind: "frame", title: "分组", ...centeredBox(this.center(), { width: 640, height: 420 }, 0) };
    this.edit((page) => ({ ...page, nodes: [node, ...page.nodes] }));
    this.store.select([node.id]);
    this.revealFrame(node.id);
    return node.id;
  };

  // ---------- 选中的内容 ----------

  selectAll = (): void => this.store.select(this.store.page().nodes.map((node) => node.id));
  clearSelection = (): void => this.store.select([]);
  remove = (): void => void this.session.remove(this.chosen, this.store.get().edgeId);
  align = (how: Alignment): void => this.edit((page) => alignNodes(page, this.chosen, how));
  reorder = (to: "front" | "back"): void => this.edit((page) => reorderNodes(page, this.chosen, to));
  lock = (locked: boolean): void => this.edit((page) => lockNodes(page, this.chosen, locked));

  ungroup = (): void => {
    const { ids, page } = ungroupNodes(this.store.page(), this.chosen);
    this.edit(() => page);
    this.store.select(ids);
  };

  // ---------- 复制粘贴 ----------

  /** 返回要放进系统剪贴板的内容 */
  copy = (): string | null => {
    const fragment = copyNodes(this.store.page(), this.chosen);
    if (fragment.nodes.length === 0) {
      return null;
    }
    this.copied = fragment;
    this.pasted = 0;
    return JSON.stringify(fragment);
  };

  cut = (): string | null => {
    const text = this.copy();
    if (text) {
      this.pasted = -1; // 剪切后第一次粘贴回原处
      this.session.cut(this.chosen);
    }
    return text;
  };

  get canPaste(): boolean {
    return this.copied !== null;
  }

  /** 粘贴系统剪贴板里的画布内容，看不懂时返回 false */
  pasteText(text: string): boolean {
    let fragment: Fragment | null = null;
    try {
      fragment = readNodesAndEdges(JSON.parse(text));
    } catch {
      return false;
    }
    if (!fragment || fragment.nodes.length === 0) {
      return false;
    }
    if (JSON.stringify(this.copied) !== text) {
      this.copied = fragment; // 从另一个标签页复制来的
      this.pasted = -1;
    }
    this.paste();
    return true;
  }

  /** 粘贴在原处旁边；原处不在视野里（换了页、挪了视角）时放在视野中间 */
  paste = (at?: Point): void => {
    const box = unionBox(this.copied?.nodes.filter((node) => !node.parentId) ?? []);
    if (!this.copied || !box) {
      return;
    }
    this.pasted += 1;
    const target = at ?? (this.isVisible(box) ? null : this.center());
    const offset = target
      ? { x: Math.round(target.x - box.x - box.width / 2), y: Math.round(target.y - box.y - box.height / 2) }
      : { x: this.pasted * pasteShift, y: this.pasted * pasteShift };
    this.insert(this.copied, offset);
  };

  duplicate = (): void => {
    const fragment = copyNodes(this.store.page(), this.chosen);
    if (fragment.nodes.length > 0) {
      this.insert(fragment, { x: pasteShift, y: pasteShift });
    }
  };

  private insert(fragment: Fragment, offset: Point): void {
    let ids: string[] = [];
    this.store.edit((pages) => {
      const result = pasteNodes(pages, this.store.page().id, fragment, offset);
      ids = result.ids;
      return result.pages;
    });
    this.store.select(ids);
  }

  // ---------- 多页 ----------

  addPage = (): void => {
    const { pages } = this.store.get();
    if (pages.length >= maxCanvasPages) {
      this.session.notify({ tone: "error", text: `最多 ${maxCanvasPages} 页，请先删掉不用的页。` });
      return;
    }
    const page = emptyPage(nextPageName(pages));
    this.store.edit((current) => addPage(current, page, this.store.page().id));
    this.store.openPage(page.id);
  };

  renamePage = (pageId: string, name: string): void => void this.store.edit((pages) => renamePage(pages, pageId, name));
  removePage = (pageId: string): void => this.session.removePage(pageId);
}
