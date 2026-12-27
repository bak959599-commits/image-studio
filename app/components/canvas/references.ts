import type { ModelCapabilities } from "@/lib/model-capabilities";
import type { CanvasMode, CanvasNode, CanvasPage, ImageNode, SlotNode, TaskNode } from "./document";
import { pageBox } from "./geometry";

// 由画布内容和选中的节点推出的信息，右侧面板用

export interface CanvasReference {
  nodeId: string;
  imageId: string;
  origin: ImageNode["origin"];
  /** 直接选中的图，还是选中任务节点带出来的结果 */
  via: "image" | "task";
  taskId: string | null;
  name: string;
  url: string;
}

export const maxReferences = 4;

const isImage = (node: CanvasNode): node is ImageNode => node.kind === "image";

/** 从上到下、从左到右；同一张图只算一次 */
function toReferences(page: CanvasPage, images: ImageNode[], via: CanvasReference["via"], limit: number): CanvasReference[] {
  const seen = new Set<string>();
  return images
    .map((node) => ({ node, box: pageBox(page, node) }))
    .sort((left, right) => left.box.y - right.box.y || left.box.x - right.box.x)
    .filter(({ node }) => !seen.has(node.imageId) && seen.add(node.imageId))
    .slice(0, limit)
    .map(({ node }) => ({ nodeId: node.id, imageId: node.imageId, origin: node.origin, via, taskId: node.taskId, name: node.prompt || node.imageId, url: node.url }));
}

/** 任务的结果：连着的图，或带着同一个任务编号的图（连线可能被删掉了） */
function resultImages(page: CanvasPage, tasks: Array<TaskNode | SlotNode>): ImageNode[] {
  const nodeIds = new Set(tasks.filter((node) => node.kind === "task").map((node) => node.id));
  const taskIds = new Set(tasks.flatMap((node) => (node.taskId ? [node.taskId] : [])));
  const linked = new Set(page.edges.filter((edge) => edge.kind === "output" && nodeIds.has(edge.from)).map((edge) => edge.to));
  return page.nodes.filter(isImage).filter((node) => linked.has(node.id) || (node.taskId !== null && taskIds.has(node.taskId)));
}

function incomingImages(page: CanvasPage, nodeId: string): ImageNode[] {
  const from = new Set(page.edges.filter((edge) => edge.to === nodeId && edge.kind === "reference").map((edge) => edge.from));
  return page.nodes.filter(isImage).filter((node) => from.has(node.id));
}

/** 选中的内容里可以作参考的图：直接选中的图优先，其次是选中任务的结果，最后是选中的分组框里的图 */
export function selectedReferences(whole: CanvasPage, selection: ReadonlySet<string>, fresh: ReadonlySet<string> = new Set(), limit = maxReferences): CanvasReference[] {
  const page = fresh.size > 0 ? { ...whole, nodes: whole.nodes.filter((node) => !fresh.has(node.id)) } : whole; // fresh 见 store.ts
  const chosen = page.nodes.filter((node) => selection.has(node.id));
  const direct = chosen.filter(isImage);
  if (direct.length > 0) {
    return toReferences(page, direct, "image", limit);
  }
  const results = resultImages(page, chosen.filter((node): node is TaskNode | SlotNode => node.kind === "task" || node.kind === "slot"));
  if (results.length > 0) {
    return toReferences(page, results, "task", limit);
  }
  return toReferences(page, page.nodes.filter(isImage).filter((node) => node.parentId && selection.has(node.parentId)), "image", limit);
}

/** 这次生成会带上什么。面板上显示的和提交的都由它算，保证两边一致 */
export function plannedInput(
  capabilities: Pick<ModelCapabilities, "imageEdit" | "maxReferenceImages"> | null,
  mode: CanvasMode,
  references: CanvasReference[],
): { mode: CanvasMode; used: CanvasReference[] } {
  if (capabilities && !capabilities.imageEdit) {
    return { mode: "text_to_image", used: [] };
  }
  return references.length > 0
    ? { mode: "image_to_image", used: references.slice(0, Math.min(maxReferences, capabilities?.maxReferenceImages ?? maxReferences)) }
    : { mode, used: [] };
}

export interface CanvasOverview {
  tasks: number;
  sources: number;
  results: number;
  relations: number;
}

export function canvasOverview(page: CanvasPage): CanvasOverview {
  return {
    tasks: page.nodes.filter((node) => node.kind === "task").length,
    sources: page.nodes.filter((node) => isImage(node) && node.origin === "source").length,
    results: page.nodes.filter((node) => isImage(node) && node.origin === "generated").length,
    relations: page.edges.length,
  };
}

export interface SelectedTask {
  node: TaskNode;
  mode: CanvasMode;
  incoming: CanvasReference[];
  results: CanvasReference[];
  /** 第几轮：参考图来自第 n 轮的结果时是 n + 1 */
  depth: number;
}

/** 选中的任务节点；选中的是结果图时，取产生它的那个任务 */
export function selectedTask(page: CanvasPage, selection: ReadonlySet<string>): SelectedTask | null {
  const chosen = page.nodes.filter((node) => selection.has(node.id));
  const taskIds = new Set(chosen.flatMap((node) => ((node.kind === "image" || node.kind === "slot") && node.taskId ? [node.taskId] : [])));
  const tasks = page.nodes.filter((node): node is TaskNode => node.kind === "task");
  const node = tasks.find((task) => selection.has(task.id)) ?? tasks.find((task) => task.taskId && taskIds.has(task.taskId));
  if (!node) {
    return null;
  }
  const incoming = toReferences(page, incomingImages(page, node.id), "image", maxReferences);
  return {
    node,
    mode: incoming.length > 0 ? "image_to_image" : node.mode,
    incoming,
    results: toReferences(page, resultImages(page, [node]), "task", 16),
    depth: taskDepth(page, tasks, node),
  };
}

/** 沿着参考图往回数最长的一条。不用递归：很长的链会超出调用深度；互相引用时不重复走 */
function taskDepth(page: CanvasPage, tasks: TaskNode[], start: TaskNode): number {
  const byTaskId = new Map(tasks.flatMap((task) => (task.taskId ? [[task.taskId, task.id] as const] : [])));
  const taskOfImage = new Map(page.nodes.filter(isImage).map((node) => [node.id, node.taskId]));
  const parents = new Map<string, Array<string | null>>();
  for (const edge of page.edges) {
    const taskId = edge.kind === "reference" ? taskOfImage.get(edge.from) : null;
    if (taskId) {
      parents.set(edge.to, [...(parents.get(edge.to) ?? []), byTaskId.get(taskId) ?? null]);
    }
  }
  const depths = new Map<string, number>();
  const entered = new Set<string>();
  const stack = [start.id];
  while (stack.length > 0) {
    const id = stack[stack.length - 1];
    const above = parents.get(id) ?? [];
    const waiting = above.filter((parent): parent is string => parent !== null && !entered.has(parent));
    if (!entered.has(id) && waiting.length > 0) {
      entered.add(id);
      stack.push(...waiting);
      continue;
    }
    entered.add(id);
    stack.pop();
    // 找不到节点的上一轮（例如已经删掉）也算一轮；还没有算完的说明绕回来了
    depths.set(id, above.reduce((deepest, parent) => Math.max(deepest, 1 + (parent === null ? 1 : depths.get(parent) ?? 0)), 1));
  }
  return depths.get(start.id) ?? 1;
}

export function sameReferences(left: CanvasReference[], right: CanvasReference[]): boolean {
  return left.length === right.length && left.every((reference, index) => reference.nodeId === right[index].nodeId && reference.via === right[index].via);
}
