import type { CanvasPage, CanvasSnapshot, CanvasViewport } from "./document";
import type { Pages } from "./operations";

export interface CanvasState {
  pages: Pages;
  pageId: string;
  selection: ReadonlySet<string>;
  /** 选中的那条自己连的线。可以和节点同时选中，删除时一起删 */
  edgeId: string | null;
  /**
   * 用户上次选择以后才放上来的结果图。任务完成不改变选择，也不能让它们悄悄成为下一次生成的参考图：
   * 等的位置或任务节点原来就选中着，要用户再点一次才算选了这些图。
   */
  fresh: ReadonlySet<string>;
  canUndo: boolean;
  canRedo: boolean;
}

const historyLimit = 100;
const nothing: ReadonlySet<string> = new Set();

const pageOf = (pages: Pages, pageId: string): CanvasPage => pages.find((page) => page.id === pageId) ?? pages[0];

/** 收回前后的记录，最后一个是现在的内容。去掉因为收回而前后变得一样的步骤；用户自己的步骤不动 */
function withoutIdleSteps(before: Pages[], after: Pages[]): Pages[] {
  return after.slice(0, -1).filter((pages, index) => {
    const isTouched = before[index] !== pages || before[index + 1] !== after[index + 1];
    return !(isTouched && JSON.stringify(pages) === JSON.stringify(after[index + 1]));
  });
}

/** 画布内容、选中的节点和撤销记录。放在组件外面，任务结果和保存随时都能读到最新的内容 */
export class CanvasStore {
  private state: CanvasState;
  private past: Pages[] = [];
  private future: Pages[] = [];
  private listeners = new Set<() => void>();
  /** 视角只在保存时用，变化时不通知，也不触发保存 */
  private viewports: Record<string, CanvasViewport> = {};

  constructor(snapshot: CanvasSnapshot) {
    this.state = { pages: snapshot.pages, pageId: snapshot.pageId, selection: nothing, edgeId: null, fresh: nothing, canUndo: false, canRedo: false };
    this.viewports = snapshot.viewports;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  get = (): CanvasState => this.state;

  page(): CanvasPage {
    return pageOf(this.state.pages, this.state.pageId);
  }

  snapshot(): CanvasSnapshot {
    const known = new Set(this.state.pages.map((page) => page.id));
    return {
      pages: this.state.pages,
      pageId: this.state.pageId,
      viewports: Object.fromEntries(Object.entries(this.viewports).filter(([id]) => known.has(id))),
    };
  }

  viewport(pageId: string): CanvasViewport | undefined {
    return this.viewports[pageId];
  }

  rememberViewport(pageId: string, viewport: CanvasViewport): void {
    this.viewports[pageId] = viewport;
  }

  /** 换成另一份内容（例如服务器上更新的一份），撤销记录随之作废 */
  replace(snapshot: CanvasSnapshot): void {
    this.past = [];
    this.future = [];
    this.viewports = { ...snapshot.viewports, ...this.viewports }; // 看过的页保持现在的视角，画面不跳
    this.update({ pages: snapshot.pages, pageId: snapshot.pageId });
  }

  /** 用户的改动：可以撤销 */
  edit(change: (pages: Pages) => Pages): boolean {
    const pages = change(this.state.pages);
    if (pages === this.state.pages) {
      return false;
    }
    this.past = [...this.past, this.state.pages].slice(-historyLimit);
    this.future = [];
    this.update({ pages });
    return true;
  }

  /**
   * 任务的进展：不是用户的操作，不能撤销。撤销记录里的每一步也同样更新，
   * 否则撤销到完成之前，节点又会变回“生成中”。
   */
  settle(change: (pages: Pages) => Pages): boolean {
    this.past = this.past.map(change);
    this.future = this.future.map(change);
    const pages = change(this.state.pages);
    if (pages === this.state.pages) {
      return false;
    }
    const before = new Set(this.state.pages.flatMap((page) => page.nodes.flatMap((node) => (node.kind === "image" ? [node.id] : []))));
    const placed = pages.flatMap((page) => page.nodes.flatMap((node) => (node.kind === "image" && !before.has(node.id) ? [node.id] : [])));
    this.update({ pages, fresh: placed.length > 0 ? new Set([...this.state.fresh, ...placed]) : this.state.fresh });
    return true;
  }

  /** 收回刚放上去的内容，连同只和它有关的撤销、重做步骤，否则用户会白按一次 */
  retract(change: (pages: Pages) => Pages): void {
    const [past, future] = [this.past, this.future].map((steps) => [...steps, this.state.pages]);
    this.settle(change);
    this.past = withoutIdleSteps(past, [...this.past, this.state.pages]);
    this.future = withoutIdleSteps(future, [...this.future, this.state.pages]);
    this.update({});
  }

  undo(): boolean {
    return this.step(this.past, this.future);
  }

  redo(): boolean {
    return this.step(this.future, this.past);
  }

  private step(from: Pages[], to: Pages[]): boolean {
    const pages = from.pop();
    if (!pages) {
      return false;
    }
    const before = this.state.pages;
    to.push(before);
    // 改动在另一页时跟着切过去，否则看不出撤销了什么
    const changed = pages.find((page) => !before.includes(page))?.id;
    const current = pages.find((page) => page.id === this.state.pageId);
    const untouched = current !== undefined && before.includes(current);
    this.update({ pages, pageId: untouched && changed ? changed : this.state.pageId });
    return true;
  }

  /** 选中这些节点。没有说明时，选中的线也取消 */
  select(ids: Iterable<string>, edgeId: string | null = null): void {
    const next = new Set(ids);
    const { selection } = this.state;
    if (next.size !== selection.size || Array.from(next).some((id) => !selection.has(id)) || this.state.fresh.size > 0 || edgeId !== this.state.edgeId) {
      this.update({ selection: next, fresh: nothing, edgeId });
    }
  }

  selectEdge(edgeId: string | null): void {
    if (edgeId !== this.state.edgeId) {
      this.update({ edgeId });
    }
  }

  openPage(pageId: string): void {
    if (pageId !== this.state.pageId && this.state.pages.some((page) => page.id === pageId)) {
      this.update({ pageId, selection: nothing, edgeId: null, fresh: nothing });
    }
  }

  private update(change: Partial<CanvasState>): void {
    const { edgeId, fresh, pages, pageId, selection } = { ...this.state, ...change };
    const page = pageOf(pages, pageId);
    const present = new Set(page.nodes.map((node) => node.id));
    const kept = page.id === this.state.pageId ? Array.from(selection).filter((id) => present.has(id)) : change.selection ? Array.from(change.selection).filter((id) => present.has(id)) : [];
    this.state = {
      pages,
      pageId: page.id,
      selection: kept.length === selection.size ? selection : kept.length === 0 ? nothing : new Set(kept),
      edgeId: page.edges.some((edge) => edge.id === edgeId) ? edgeId : null,
      fresh,
      canUndo: this.past.length > 0,
      canRedo: this.future.length > 0,
    };
    this.listeners.forEach((listener) => listener());
  }
}
