import { sizeFromDimensions } from "@/lib/image-options";
import type { ImageSizeOption } from "@/lib/image-options";
import { titleFromPrompt } from "@/lib/conversation-title";
import type { PublicImage } from "@/lib/types";
import { createId, isSubmissionId, maxCanvasPages, safeBox, slotSize, taskSizeLabel } from "./document";
import type {
  CanvasEdge,
  CanvasMode,
  CanvasNode,
  CanvasPage,
  CanvasQuantity,
  FrameNode,
  ImageNode,
  SlotNode,
  TaskNode,
} from "./document";
import { centerInside, pageBox, unionBox } from "./geometry";
import type { Box } from "./geometry";

// 对画布内容的每一种改动。都是纯函数：没有变化时返回原来的对象，调用者据此判断要不要保存。

export type Pages = CanvasPage[];
export interface Point {
  x: number;
  y: number;
}

const taskNodeSize = { width: 360, height: 224 };
const columnGap = 76;
const slotGap = 38;
const frameMargin = { side: 24, top: 56, bottom: 24 };

export function changePage(pages: Pages, pageId: string, change: (page: CanvasPage) => CanvasPage): Pages {
  let changed = false;
  const next = pages.map((page) => {
    const result = page.id === pageId ? change(page) : page;
    changed ||= result !== page;
    return result;
  });
  return changed ? next : pages;
}

/** 改一部分节点；change 返回原对象表示不改，返回 null 表示删掉 */
function changeNodes(page: CanvasPage, change: (node: CanvasNode) => CanvasNode | null): CanvasPage {
  let changed = false;
  const nodes = page.nodes.flatMap((node) => {
    const next = change(node);
    changed ||= next !== node;
    return next ? [next] : [];
  });
  if (!changed) {
    return page;
  }
  const left = new Set(nodes.map((node) => node.id));
  const edges = nodes.length < page.nodes.length ? page.edges.filter((edge) => left.has(edge.from) && left.has(edge.to)) : page.edges;
  return { ...page, nodes, edges };
}

export function changeNode<T extends CanvasNode>(page: CanvasPage, id: string, change: (node: T) => T): CanvasPage {
  return changeNodes(page, (node) => (node.id === id ? change(node as T) : node));
}

export function addNodes(page: CanvasPage, nodes: CanvasNode[], edges: CanvasEdge[] = []): CanvasPage {
  return nodes.length + edges.length === 0 ? page : { ...page, nodes: [...page.nodes, ...nodes.map((node) => safeBox(node))], edges: [...page.edges, ...edges] };
}

/** 选中的节点，加上选中的分组框里的 */
function withChildren(page: CanvasPage, ids: Iterable<string>): Set<string> {
  const chosen = new Set(ids);
  return new Set([...chosen, ...page.nodes.flatMap((node) => (node.parentId && chosen.has(node.parentId) ? [node.id] : []))]);
}

/** 删除节点，分组框连同里面的一起删；锁定的留下，锁定的框里面的内容也不跟着删 */
export function removeNodes(page: CanvasPage, ids: Iterable<string>): CanvasPage {
  const chosen = new Set(ids);
  const removed = withChildren(page, page.nodes.filter((node) => chosen.has(node.id) && !(node.kind === "frame" && node.locked)).map((node) => node.id));
  const kept = new Set(page.nodes.filter((node) => removed.has(node.id) && node.locked).map((node) => node.id));
  for (const node of page.nodes) {
    if (kept.has(node.id) && node.parentId) {
      kept.add(node.parentId); // 里面有锁定的，框也留下
    }
  }
  return changeNodes(page, (node) => (removed.has(node.id) && !kept.has(node.id) ? null : node));
}

export function removeEdge(page: CanvasPage, id: string): CanvasPage {
  const edges = page.edges.filter((edge) => edge.id !== id);
  return edges.length === page.edges.length ? page : { ...page, edges };
}

/** 用户从一个节点拉线到另一个节点 */
export function connect(page: CanvasPage, from: string, to: string): CanvasPage {
  if (from === to || page.edges.some((edge) => edge.from === from && edge.to === to)) {
    return page;
  }
  return { ...page, edges: [...page.edges, { id: createId("edge"), from, to, kind: "relation" }] };
}

// ---------- 图片和任务 ----------

export function generatedImageNode(image: PublicImage, box: Box): ImageNode {
  const width = image.pixelWidth || image.width;
  const height = image.pixelHeight || image.height;
  return {
    id: createId("node"), kind: "image", ...box, imageId: image.id, origin: "generated", taskId: image.taskId,
    prompt: image.prompt, url: image.url, pixelWidth: width || 1024, pixelHeight: height || 1024,
  };
}

/** 新内容放在视野中间，连续加入的依次错开 */
export function centeredBox(center: Point, size: { width: number; height: number }, order: number): Box {
  return {
    x: Math.round(center.x - size.width / 2 + (order % 4) * 28),
    y: Math.round(center.y - size.height / 2 + (Math.floor(order / 4) % 6) * 28),
    ...size,
  };
}

export interface RunInput {
  /** 提交编号；示例不提交，不用给 */
  submissionId?: string;
  prompt: string;
  mode: CanvasMode;
  size: ImageSizeOption;
  resolution: string;
  quality: string;
  quantity: CanvasQuantity;
  modelId: string | null;
  modelName: string;
  /** 参考图节点 */
  referenceIds: string[];
  status?: "running" | "draft";
  title?: string;
}

/** 往下找一处不压住已有内容的位置，返回这一块的竖直中点 */
function freeMiddle(page: CanvasPage, wanted: Box): number {
  const boxes = page.nodes.filter((node) => node.kind !== "frame").map((node) => pageBox(page, node))
    .filter((box) => box.x < wanted.x + wanted.width && box.x + box.width > wanted.x)
    .sort((left, right) => left.y - right.y);
  let { y } = wanted;
  for (const box of boxes) {
    if (box.y < y + wanted.height + slotGap && box.y + box.height + slotGap > y) {
      y = box.y + box.height + slotGap;
    }
  }
  return Math.round(y + wanted.height / 2);
}

/** 新建“参考图 → 任务 → 结果位置”。有参考图时接在它们右边，否则放在视野中间 */
export function createRun(page: CanvasPage, input: RunInput, center: Point): { page: CanvasPage; nodeId: string; ids: string[]; box: Box } {
  const draft = input.status === "draft";
  const taskId = draft ? "" : input.submissionId ?? "";
  const references = input.referenceIds.flatMap((id) => page.nodes.filter((node): node is ImageNode => node.id === id && node.kind === "image"));
  const slot = slotSize(input.size);
  const columns = input.quantity === 4 ? 2 : 1; // 两张上下排：左右排的话，连到第二张的线要从第一张背后穿过
  const rows = Math.ceil(input.quantity / columns);
  const outputWidth = columns * slot.width + (columns - 1) * slotGap;
  const outputHeight = rows * slot.height + (rows - 1) * slotGap;
  const source = unionBox(references.map((node) => pageBox(page, node)));
  const taskX = Math.round(source ? source.x + source.width + columnGap : center.x - (taskNodeSize.width + columnGap + outputWidth) / 2);
  const wanted = Math.round(source ? source.y + source.height / 2 : center.y);
  const tall = Math.max(taskNodeSize.height, outputHeight);
  const middle = freeMiddle(page, { x: taskX, y: wanted - tall / 2, width: taskNodeSize.width + columnGap + outputWidth, height: tall });

  const task: TaskNode = {
    id: createId("node"), kind: "task", x: taskX, y: middle - taskNodeSize.height / 2, ...taskNodeSize,
    taskId, status: draft ? "draft" : "running", error: "",
    title: input.title ?? titleFromPrompt(input.prompt.trim().split(/\n+/)[0] ?? "", "生成任务"),
    prompt: input.prompt, mode: input.mode, size: input.size, resolution: input.resolution, quality: input.quality,
    quantity: input.quantity, modelId: input.modelId, modelName: input.modelName, referenceCount: references.length, outputCount: input.quantity,
    branchCount: new Set(references.flatMap((node) => (node.taskId ? [node.taskId] : []))).size,
  };
  const slots = Array.from({ length: input.quantity }, (_, index): SlotNode => ({
    id: createId("node"), kind: "slot",
    x: taskX + taskNodeSize.width + columnGap + (index % columns) * (slot.width + slotGap),
    y: Math.round(middle - outputHeight / 2) + Math.floor(index / columns) * (slot.height + slotGap),
    ...slot, taskId, place: index, status: draft ? "draft" : "loading", error: "", label: taskSizeLabel(input.size, input.resolution),
  }));
  const edges: CanvasEdge[] = [
    ...references.map((node, index): CanvasEdge => ({ id: createId("edge"), from: node.id, to: task.id, kind: "reference", ...(index === 0 ? { label: "参考输入" } : {}) })),
    ...slots.map((node, index): CanvasEdge => ({ id: createId("edge"), from: task.id, to: node.id, kind: draft ? "draft" : "output", ...(index === 0 ? { label: "生成结果" } : {}) })),
  ];
  return {
    page: addNodes(page, [task, ...slots], edges),
    nodeId: task.id,
    ids: [task.id, ...slots.map((node) => node.id)],
    box: unionBox([task, ...slots, ...(source ? [source] : [])]) ?? task,
  };
}

function changeAll(pages: Pages, change: (page: CanvasPage) => CanvasPage): Pages {
  const next = pages.map(change);
  return next.some((page, index) => page !== pages[index]) ? next : pages;
}

const isWaiting = (node: CanvasNode): node is TaskNode | SlotNode =>
  (node.kind === "task" && node.status === "running") || (node.kind === "slot" && node.status === "loading");

/** 提交有了答复：把提交编号换成任务编号 */
export function bindTask(pages: Pages, submissionId: string, taskId: string): Pages {
  return changeAll(pages, (page) => changeNodes(page, (node) => (isWaiting(node) && node.taskId === submissionId ? { ...node, taskId } : node)));
}

/** 收回一次提交放上去的内容 */
export function dropSubmission(pages: Pages, submissionId: string): Pages {
  return changeAll(pages, (page) => changeNodes(page, (node) => (isWaiting(node) && node.taskId === submissionId ? null : node)));
}

/** 没有提交成功。unsure：没有收到答复，任务可能已经建好了 */
export function failSubmission(pages: Pages, submissionId: string, error: string, unsure = false): Pages {
  return changeAll(pages, (page) =>
    changeNodes(page, (node) => {
      if (!isWaiting(node) || node.taskId !== submissionId) {
        return node;
      }
      return node.kind === "task" ? { ...node, taskId: "", status: "failed", error, ...(unsure ? { unsure } : {}) } : { ...node, taskId: "", status: "failed", error };
    }),
  );
}

/** 图片按比例放进原来的位置，居中 */
function fitInside(box: Box, image: PublicImage): Box {
  const width = image.pixelWidth || image.width;
  const height = image.pixelHeight || image.height;
  if (!(width > 0 && height > 0)) {
    return { x: box.x, y: box.y, width: box.width, height: box.height };
  }
  const scale = Math.min(box.width / width, box.height / height);
  const fitted = { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) };
  return { x: box.x + Math.round((box.width - fitted.width) / 2), y: box.y + Math.round((box.height - fitted.height) / 2), ...fitted };
}

export interface FinishedTask {
  id: string;
  images: PublicImage[];
  /** 只生成了一部分时的说明 */
  errorMessage: string | null;
}

/**
 * 每个还在等的位置放哪一张：先放自己的那一张；只生成了一部分时，有的位置自己那张没有生成，
 * 而有的图的位置已经被用户删掉了，就把这些图依次补给还空着的位置，已付费的图不能因此放不上来。
 */
function assignImages(pages: Pages, task: FinishedTask): Map<CanvasNode, PublicImage> {
  const nodes = pages.flatMap((page) => page.nodes);
  const slots = nodes.filter((node): node is SlotNode => node.kind === "slot" && node.taskId === task.id && node.status === "loading");
  const placed = nodes.flatMap((node) => (node.kind === "image" ? [node.imageId] : []));
  const assigned = new Map<CanvasNode, PublicImage>();
  for (const slot of slots) {
    const own = task.images[slot.place];
    // 只生成了一部分时，剪切着的位置自己那张可能已经补给了别的位置，粘贴回来不再放一张一样的
    if (own && !(task.errorMessage && placed.includes(own.id))) {
      assigned.set(slot, own);
    }
  }
  const used = new Set([...placed, ...[...assigned.values()].map((image) => image.id)]);
  const left = task.images.filter((image) => !used.has(image.id));
  for (const slot of slots.filter((item) => !assigned.has(item)).sort((first, second) => first.place - second.place)) {
    const image = left.shift();
    if (image) {
      assigned.set(slot, image);
    }
  }
  return assigned;
}

/**
 * 任务完成。用户删掉的位置不再补，多于请求数的图错开放在最后一张旁边。
 * 只认“正在等”的位置，所以重复执行不会放第二次；同样的内容总是得到同样的结果，撤销记录里的每一步也能这样更新。
 */
export function finishTask(pages: Pages, task: FinishedTask): Pages {
  const assigned = assignImages(pages, task);
  return changeAll(pages, (page) => {
    let last: ImageNode | null = null;
    const next = changeNodes(page, (node) => {
      if (node.kind === "task" && node.taskId === task.id && node.status === "running") {
        return { ...node, status: "succeeded", error: "", outputCount: task.images.length };
      }
      if (node.kind !== "slot" || node.taskId !== task.id || node.status !== "loading") {
        return node;
      }
      const image = assigned.get(node);
      if (!image) {
        return { ...node, status: "failed", error: task.errorMessage || "图片没有生成，或已从历史记录里删除" };
      }
      last = { ...generatedImageNode(image, fitInside(node, image)), id: node.id, parentId: node.parentId, locked: node.locked };
      return last;
    });
    const owner = page.nodes.find((node): node is TaskNode => node.kind === "task" && node.taskId === task.id && node.status === "running");
    const extra = last && owner ? task.images.slice(owner.quantity) : [];
    if (!last || !owner || extra.length === 0) {
      return next;
    }
    const base: ImageNode = last;
    const nodes = extra.map((image, index): ImageNode => {
      const shift = (index + 1) * 28;
      return { ...generatedImageNode(image, fitInside({ ...base, x: base.x + shift, y: base.y + shift }, image)), id: `${base.id}_${index + 1}`, parentId: base.parentId };
    });
    return addNodes(next, nodes, nodes.map((node) => ({ id: `edge_${node.id}`, from: owner.id, to: node.id, kind: "output" })));
  });
}

export function failTask(pages: Pages, taskId: string, error: string): Pages {
  return changeAll(pages, (page) =>
    changeNodes(page, (node) => {
      if (node.kind === "task" && node.taskId === taskId && node.status === "running") {
        return { ...node, status: "failed", error };
      }
      return node.kind === "slot" && node.taskId === taskId && node.status === "loading" ? { ...node, status: "failed", error } : node;
    }),
  );
}

/** 已停止：不会再有图，等图的位置一起去掉 */
export function cancelTask(pages: Pages, taskId: string, note: string): Pages {
  return changeAll(pages, (page) =>
    changeNodes(page, (node) => {
      if (node.kind === "slot" && node.taskId === taskId && node.status === "loading") {
        return null;
      }
      return node.kind === "task" && node.taskId === taskId && node.status === "running" ? { ...node, status: "canceled", error: note } : node;
    }),
  );
}

/** 还在等结果的编号，包括提交编号；空的也算一个 */
export function waitingKeys(pages: Pages): string[] {
  return Array.from(new Set(pages.flatMap((page) => page.nodes.filter(isWaiting).map((node) => node.taskId))));
}

/** 画布上还在等结果的任务编号，不包括还没有答复的提交 */
export function waitingTaskIds(pages: Pages): string[] {
  return waitingKeys(pages).filter((taskId) => taskId !== "" && !isSubmissionId(taskId));
}

/** 画布上放了这个任务的几张图，同一张只算一次 */
export function placedImages(pages: Pages, taskId: string): number {
  return new Set(pages.flatMap((page) => page.nodes.flatMap((node) => (node.kind === "image" && node.taskId === taskId ? [node.imageId] : [])))).size;
}

/** 每个编号还有几个等图的位置 */
export function waitingPlaces(pages: Pages): Map<string, number> {
  const places = new Map<string, number>();
  for (const node of pages.flatMap((page) => page.nodes)) {
    if (node.kind === "slot" && node.status === "loading") {
      places.set(node.taskId, (places.get(node.taskId) ?? 0) + 1);
    }
  }
  return places;
}

// ---------- 分组、排列 ----------

/** 拖动或改大小结束后写回位置 */
export function placeNodes(page: CanvasPage, boxes: ReadonlyMap<string, Partial<Box>>): CanvasPage {
  return changeNodes(page, (node) => {
    const box = boxes.get(node.id);
    if (!box) {
      return node;
    }
    const next = safeBox({ x: box.x ?? node.x, y: box.y ?? node.y, width: box.width ?? node.width, height: box.height ?? node.height }, node);
    return next.x === node.x && next.y === node.y && next.width === node.width && next.height === node.height ? node : { ...node, ...next };
  });
}

/** 换到另一个分组框里（或移出来），在页面上的位置不变 */
function moveInto(page: CanvasPage, node: CanvasNode, frame: CanvasNode | undefined): CanvasNode {
  if (node.parentId === frame?.id) {
    return node;
  }
  const box = pageBox(page, node);
  const moved = { ...node, x: box.x - (frame?.x ?? 0), y: box.y - (frame?.y ?? 0) };
  if (frame) {
    return { ...moved, parentId: frame.id };
  }
  delete moved.parentId;
  return moved;
}

/** 拖动结束：中心落在哪个分组框里就归它，拖出来就移出。跟着分组框一起动的不变 */
export function settleIntoFrames(page: CanvasPage, ids: Iterable<string>): CanvasPage {
  const moved = new Set(ids);
  const frames = page.nodes.filter((node): node is FrameNode => node.kind === "frame" && !node.locked).reverse();
  return changeNodes(page, (node) => {
    if (!moved.has(node.id) || node.kind === "frame" || (node.parentId && moved.has(node.parentId))) {
      return node;
    }
    const box = pageBox(page, node);
    const current = page.nodes.find((item) => item.id === node.parentId); // 框锁住了，里面的也仍然属于它
    return moveInto(page, node, current && centerInside(box, current) ? current : frames.find((frame) => centerInside(box, frame)));
  });
}

export function groupNodes(page: CanvasPage, ids: Iterable<string>, title = "分组"): { page: CanvasPage; frameId: string } | null {
  const chosen = withChildren(page, ids);
  const members = page.nodes.filter((node) => chosen.has(node.id) && node.kind !== "frame" && !node.locked);
  const box = unionBox(members.map((node) => pageBox(page, node)));
  if (!box) {
    return null;
  }
  const frame: FrameNode = {
    id: createId("node"), kind: "frame", title,
    x: box.x - frameMargin.side, y: box.y - frameMargin.top,
    width: box.width + frameMargin.side * 2, height: box.height + frameMargin.top + frameMargin.bottom,
  };
  const inside = new Set(members.map((node) => node.id));
  const next = changeNodes({ ...page, nodes: [frame, ...page.nodes] }, (node) => (inside.has(node.id) ? moveInto(page, node, frame) : node));
  // 原来的框里已经没有东西了
  const empty = page.nodes.filter((node) => node.kind === "frame" && chosen.has(node.id) && !node.locked && !next.nodes.some((item) => item.parentId === node.id));
  return { page: removeNodes(next, empty.map((node) => node.id)), frameId: frame.id };
}

/** 去掉分组框，里面的内容留在原处 */
export function ungroupNodes(page: CanvasPage, ids: Iterable<string>): { page: CanvasPage; ids: string[] } {
  const chosen = new Set(ids);
  const frames = new Set(page.nodes.filter((node) => node.kind === "frame" && chosen.has(node.id) && !node.locked).map((node) => node.id));
  const released = page.nodes.filter((node) => node.parentId && frames.has(node.parentId)).map((node) => node.id);
  const next = changeNodes(page, (node) => (node.parentId && frames.has(node.parentId) ? moveInto(page, node, undefined) : node));
  return { page: changeNodes(next, (node) => (frames.has(node.id) ? null : node)), ids: released };
}

export type Alignment = "left" | "center" | "right" | "top" | "middle" | "bottom" | "spread-x" | "spread-y";

export function alignNodes(page: CanvasPage, ids: Iterable<string>, how: Alignment): CanvasPage {
  const chosen = new Set(ids);
  const items = page.nodes
    .filter((node) => chosen.has(node.id) && !node.locked && !(node.parentId && chosen.has(node.parentId)))
    .map((node) => ({ node, box: pageBox(page, node) }));
  const outer = unionBox(items.map((item) => item.box));
  if (!outer || items.length < 2) {
    return page;
  }
  const target = new Map<string, Partial<Box>>();
  const move = ({ box, node }: (typeof items)[number], to: Partial<Point>): void => {
    target.set(node.id, { x: node.x + (to.x ?? box.x) - box.x, y: node.y + (to.y ?? box.y) - box.y });
  };
  if (how === "spread-x" || how === "spread-y") {
    const [start, size] = how === "spread-x" ? (["x", "width"] as const) : (["y", "height"] as const);
    const sorted = [...items].sort((left, right) => left.box[start] - right.box[start]);
    const gap = (outer[size] - sorted.reduce((sum, item) => sum + item.box[size], 0)) / (sorted.length - 1);
    let at = outer[start];
    for (const item of sorted) {
      move(item, { [start]: Math.round(at) });
      at += item.box[size] + gap;
    }
  } else {
    for (const item of items) {
      const { height, width } = item.box;
      move(item, {
        ...(how === "left" ? { x: outer.x } : how === "right" ? { x: outer.x + outer.width - width } : how === "center" ? { x: Math.round(outer.x + (outer.width - width) / 2) } : {}),
        ...(how === "top" ? { y: outer.y } : how === "bottom" ? { y: outer.y + outer.height - height } : how === "middle" ? { y: Math.round(outer.y + (outer.height - height) / 2) } : {}),
      });
    }
  }
  return placeNodes(page, target);
}

export function reorderNodes(page: CanvasPage, ids: Iterable<string>, to: "front" | "back"): CanvasPage {
  const chosen = withChildren(page, ids);
  const moved = page.nodes.filter((node) => chosen.has(node.id));
  const others = page.nodes.filter((node) => !chosen.has(node.id));
  const nodes = to === "front" ? [...others, ...moved] : [...moved, ...others];
  return nodes.every((node, index) => node === page.nodes[index]) ? page : { ...page, nodes };
}

export function lockNodes(page: CanvasPage, ids: Iterable<string>, locked: boolean): CanvasPage {
  const chosen = new Set(ids);
  return changeNodes(page, (node) => (chosen.has(node.id) && Boolean(node.locked) !== locked ? { ...node, locked } : node));
}

// ---------- 复制粘贴 ----------

export type Fragment = Pick<CanvasPage, "nodes" | "edges">;

/** 复制的内容用页面坐标，不依赖原来的分组框 */
export function copyNodes(page: CanvasPage, ids: Iterable<string>): Fragment {
  const chosen = withChildren(page, ids);
  const nodes = page.nodes
    .filter((node) => chosen.has(node.id))
    .map((node) => (node.parentId && !chosen.has(node.parentId) ? moveInto(page, node, undefined) : node));
  return { nodes, edges: page.edges.filter((edge) => chosen.has(edge.from) && chosen.has(edge.to)) };
}

/**
 * 粘贴，换成新的 id。正在等图的内容例外：画布上已经没有原来那一个了（剪切后粘贴），就还用原来的 id 接着等；
 * 原来的还在，这份就只是配置的副本，不再等同一批图。
 */
export function pasteNodes(pages: Pages, pageId: string, fragment: Fragment, offset: Point): { pages: Pages; ids: string[] } {
  const present = new Set(pages.flatMap((page) => page.nodes.map((node) => node.id)));
  const stillWaiting = new Set(fragment.nodes.filter((node) => isWaiting(node) && !present.has(node.id)).map((node) => node.id));
  const ids = new Map(fragment.nodes.map((node) => [node.id, stillWaiting.has(node.id) ? node.id : createId("node")]));
  const nodes = fragment.nodes.map((node): CanvasNode => {
    const parentId = node.parentId ? ids.get(node.parentId) : undefined;
    const placed = { ...node, id: ids.get(node.id) as string, x: node.x + (parentId ? 0 : offset.x), y: node.y + (parentId ? 0 : offset.y) };
    delete placed.locked;
    delete placed.parentId;
    if (parentId) {
      placed.parentId = parentId;
    }
    if (!isWaiting(placed) || stillWaiting.has(node.id)) {
      return placed;
    }
    return placed.kind === "task" ? { ...placed, taskId: "", status: "draft" } : { ...placed, taskId: "", status: "draft" };
  });
  const drafts = new Set(nodes.filter((node) => node.kind === "task" && node.status === "draft").map((node) => node.id));
  const edges = fragment.edges.map((edge): CanvasEdge => {
    const from = ids.get(edge.from) as string;
    return { ...edge, id: createId("edge"), from, to: ids.get(edge.to) as string, kind: edge.kind === "output" && drafts.has(from) ? "draft" : edge.kind };
  });
  const linked = new Set(edges.map((edge) => edge.to));
  return {
    pages: changePage(pages, pageId, (page) => {
      // 只剪切了等图的位置时，重新连回同一页上的任务
      const owners = page.nodes.filter((node) => node.kind === "task" && node.status === "running");
      const relinked = nodes.flatMap((node): CanvasEdge[] => {
        const owner = node.kind === "slot" && node.status === "loading" && !linked.has(node.id) ? owners.find((item) => item.kind === "task" && item.taskId === node.taskId) : undefined;
        return owner ? [{ id: createId("edge"), from: owner.id, to: node.id, kind: "output" }] : [];
      });
      return addNodes(page, nodes, [...edges, ...relinked]);
    }),
    ids: nodes.filter((node) => !node.parentId).map((node) => node.id),
  };
}

// ---------- 多页 ----------

/**
 * 另存成一页副本。还在等图的节点换新的 id：粘贴时靠 id 分辨“剪切来的，接着等”和“复制来的，只是配置”，
 * 和原来那页重复的话，从副本里剪切出来的会被当成复制的，不再等图。
 */
export function copyOfPage(page: CanvasPage, name: string): CanvasPage {
  const ids = new Map(page.nodes.filter(isWaiting).map((node) => [node.id, createId("node")]));
  const idOf = (id: string): string => ids.get(id) ?? id;
  return {
    id: createId("page"),
    name,
    nodes: page.nodes.map((node) => (ids.has(node.id) ? { ...node, id: idOf(node.id) } : node)),
    edges: page.edges.map((edge) => ({ ...edge, from: idOf(edge.from), to: idOf(edge.to) })),
  };
}

export function nextPageName(pages: Pages): string {
  const names = new Set(pages.map((page) => page.name));
  let number = pages.length + 1;
  while (names.has(`第 ${number} 页`)) {
    number += 1;
  }
  return `第 ${number} 页`;
}

export function addPage(pages: Pages, page: CanvasPage, afterId?: string): Pages {
  if (pages.length >= maxCanvasPages) {
    return pages;
  }
  const at = afterId ? pages.findIndex((item) => item.id === afterId) + 1 : 0;
  return at > 0 ? [...pages.slice(0, at), page, ...pages.slice(at)] : [...pages, page];
}

export function renamePage(pages: Pages, pageId: string, name: string): Pages {
  const trimmed = name.trim().slice(0, 40);
  return changePage(pages, pageId, (page) => (trimmed && trimmed !== page.name ? { ...page, name: trimmed } : page));
}

/** 至少留一页 */
export function removePage(pages: Pages, pageId: string): Pages {
  return pages.length > 1 && pages.some((page) => page.id === pageId) ? pages.filter((page) => page.id !== pageId) : pages;
}

export function sizeOfImage(node: Pick<ImageNode, "pixelWidth" | "pixelHeight">): ImageSizeOption {
  return sizeFromDimensions(node.pixelWidth, node.pixelHeight);
}

export function uploadedImageNode(input: { imageId: string; url: string; name: string; width: number; height: number }, box: Box): ImageNode {
  return {
    id: createId("node"), kind: "image", ...box, imageId: input.imageId, origin: "source", taskId: null,
    prompt: input.name, url: input.url, pixelWidth: input.width || 1024, pixelHeight: input.height || 1024,
  };
}
