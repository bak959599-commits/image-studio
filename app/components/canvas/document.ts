import { imageSizeLabels, ratioForOption, sizeOptions } from "@/lib/image-options";
import type { ImageSizeOption } from "@/lib/image-options";
import { isCustomResolution } from "@/lib/model-capabilities";

/**
 * 画布的内容和保存格式。这里只有数据，不涉及怎么画出来。
 *
 * 上线之后，任何让旧内容读不出来的改动（多一个必填的字段、少一种取值、改字段的意思）都必须把 canvasFormat 加一，
 * 并在 readSnapshot 里把旧格式转换过来。只加可以不填的字段不用。
 * 忘了转换时不会丢内容：读不出来的节点会提示用户，用户同意去掉之前不保存（session 的 holdIfSkipped）。但用户已经用不了它们了。
 */
export const canvasFormat = 1;

export type TaskNodeStatus = "draft" | "running" | "succeeded" | "failed" | "canceled";
export type CanvasMode = "text_to_image" | "image_to_image";
export type CanvasQuantity = 1 | 2 | 4;

interface NodeBase {
  id: string;
  /** 在分组框里时，相对分组框左上角 */
  x: number;
  y: number;
  width: number;
  height: number;
  /** 所在的分组框 */
  parentId?: string;
  locked?: boolean;
}

export interface ImageNode extends NodeBase {
  kind: "image";
  imageId: string;
  origin: "generated" | "source";
  taskId: string | null;
  /** 生成图的提示词，或上传图的文件名 */
  prompt: string;
  url: string;
  pixelWidth: number;
  pixelHeight: number;
}

export interface TaskNode extends NodeBase {
  kind: "task";
  /** 服务器给的任务编号；提交后还没有答复时是提交编号，见 createSubmissionId；示例和配置副本为空 */
  taskId: string;
  status: TaskNodeStatus;
  error: string;
  /** 没有收到提交的答复：任务可能已经建好并扣费，重新生成前要先提醒 */
  unsure?: boolean;
  title: string;
  prompt: string;
  mode: CanvasMode;
  size: ImageSizeOption;
  resolution: string;
  quality: string;
  quantity: CanvasQuantity;
  modelId: string | null;
  modelName: string;
  referenceCount: number;
  outputCount: number;
  /** 参考图来自几个任务 */
  branchCount: number;
}

/** 结果的位置：等图时、失败后，以及示例流程里。图来了以后由同一个 id 的图片节点代替，连线和分组因此不用改 */
export interface SlotNode extends NodeBase {
  kind: "slot";
  taskId: string;
  /** 放这个任务的第几张图，从 0 数起。位置可以剪切到别的页、等任务完成后才粘贴，靠它才不会把同一张图放两次 */
  place: number;
  status: "loading" | "failed" | "draft";
  error: string;
  label: string;
}

export interface NoteNode extends NodeBase {
  kind: "note";
  text: string;
}

export interface FrameNode extends NodeBase {
  kind: "frame";
  title: string;
}

export type CanvasNode = ImageNode | TaskNode | SlotNode | NoteNode | FrameNode;

export interface CanvasEdge {
  id: string;
  from: string;
  to: string;
  /** relation 是用户自己连的线，其余随任务产生 */
  kind: "reference" | "output" | "draft" | "relation";
  label?: string;
}

export interface CanvasPage {
  id: string;
  name: string;
  /** 靠后的画在上面 */
  nodes: CanvasNode[];
  edges: CanvasEdge[];
}

/** 看着哪里：视野中间在页面上的位置。不记左上角，否则在大屏幕上存的，到手机上打开就看不到内容 */
export interface CanvasViewport {
  x: number;
  y: number;
  zoom: number;
}

export interface CanvasSnapshot {
  pages: CanvasPage[];
  pageId: string;
  viewports: Record<string, CanvasViewport>;
}

export const maxCanvasPages = 40;
export const zoomRange = { min: 0.05, max: 4 };

export function createId(prefix: string): string {
  const random = crypto.getRandomValues(new Uint8Array(9)); // http 的内网地址上没有 crypto.randomUUID
  return `${prefix}_${Array.from(random, (byte) => byte.toString(16).padStart(2, "0")).join("")}`;
}

const submissionPrefix = "submit_";

/** 一次提交的编号，写在这次提交的任务节点和结果位置上。收到答复后换成任务编号，靠它就不用猜哪些节点属于哪次提交 */
export const createSubmissionId = (): string => createId("submit");
export const isSubmissionId = (taskId: string): boolean => taskId.startsWith(submissionPrefix);

export function emptyPage(name = "第 1 页"): CanvasPage {
  return { id: createId("page"), name, nodes: [], edges: [] };
}

export function emptySnapshot(): CanvasSnapshot {
  const page = emptyPage();
  return { pages: [page], pageId: page.id, viewports: {} };
}

const isRecord = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);
const isText = (value: unknown): value is string => typeof value === "string";
const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);
const isOptional = (value: unknown, check: (value: unknown) => boolean): boolean => value === undefined || check(value);
const isFlag = (value: unknown): value is boolean => typeof value === "boolean";
const isOneOf = (value: unknown, options: readonly unknown[]): boolean => options.includes(value);
/**
 * 只认本站图片接口的地址（lib/db.ts 的 imagePublicUrl）。内容也可能来自剪贴板，不能让画布去请求别的网站：
 * 浏览器会去掉地址里的制表符和换行，也把反斜杠当斜杠，所以按允许的字符来认，不逐个排除。
 */
const isImageUrl = (value: unknown): boolean => isText(value) && /^\/api\/files\/[\w.~!*'()%/-]+$/.test(value) && !/\.\.|%2e/i.test(value);

/** 坐标和尺寸的范围。超出的读进来时收回到范围内，写出去时也不会超出 */
const maxPosition = 1_000_000;
const maxSize = 20_000;
const clamp = (value: number, min: number, max: number): number => Math.min(max, Math.max(min, value));

/** 位置和大小保证能存能读：不是有限数字时用 fallback */
export function safeBox<T extends { x: number; y: number; width: number; height: number }>(box: T, fallback: Pick<T, "x" | "y" | "width" | "height"> = { x: 0, y: 0, width: 100, height: 100 } as T): T {
  const next = {
    x: clamp(isNumber(box.x) ? box.x : fallback.x, -maxPosition, maxPosition),
    y: clamp(isNumber(box.y) ? box.y : fallback.y, -maxPosition, maxPosition),
    width: clamp(isNumber(box.width) ? box.width : fallback.width, 1, maxSize),
    height: clamp(isNumber(box.height) ? box.height : fallback.height, 1, maxSize),
  };
  return next.x === box.x && next.y === box.y && next.width === box.width && next.height === box.height ? box : { ...box, ...next };
}

const nodeChecks: Record<CanvasNode["kind"], (node: Record<string, unknown>) => boolean> = {
  image: (node) =>
    [node.imageId, node.prompt].every(isText) && isImageUrl(node.url) && [node.pixelWidth, node.pixelHeight].every(isNumber) &&
    isOneOf(node.origin, ["generated", "source"]) && (node.taskId === null || isText(node.taskId)),
  task: (node) =>
    [node.taskId, node.error, node.title, node.prompt, node.resolution, node.quality, node.modelName].every(isText) &&
    [node.referenceCount, node.outputCount, node.branchCount].every(isNumber) && (node.modelId === null || isText(node.modelId)) && isOptional(node.unsure, isFlag) &&
    isOneOf(node.status, ["draft", "running", "succeeded", "failed", "canceled"]) && isOneOf(node.mode, ["text_to_image", "image_to_image"]) &&
    isOneOf(node.size, sizeOptions) && isOneOf(node.quantity, [1, 2, 4]),
  slot: (node) => [node.taskId, node.error, node.label].every(isText) && isOneOf(node.place, [0, 1, 2, 3]) && isOneOf(node.status, ["loading", "failed", "draft"]),
  note: (node) => isText(node.text),
  frame: (node) => isText(node.title),
};

function isNode(value: unknown): value is CanvasNode {
  return (
    isRecord(value) && isText(value.id) && [value.x, value.y].every(isNumber) &&
    [value.width, value.height].every((size) => isNumber(size) && size > 0) && isOptional(value.parentId, isText) && isOptional(value.locked, isFlag) &&
    isText(value.kind) && Object.hasOwn(nodeChecks, value.kind) && nodeChecks[value.kind as CanvasNode["kind"]](value)
  );
}

export interface ReadContent {
  nodes: CanvasNode[];
  edges: CanvasEdge[];
  /** 看不懂而略过的节点数 */
  skipped: number;
}

/** 读一组节点和连线：看不懂的节点、连着它们的线略过，编号重复的线换一个编号；分组框不见了的节点留下 */
export function readNodesAndEdges(value: unknown): ReadContent | null {
  if (!isRecord(value) || !Array.isArray(value.nodes) || !Array.isArray(value.edges)) {
    return null;
  }
  const known = new Map(value.nodes.filter(isNode).map((node) => [node.id, safeBox(node)]));
  const edgeIds = new Set<string>();
  const edges = value.edges.flatMap((edge): CanvasEdge[] => {
    const valid =
      isRecord(edge) && isText(edge.id) && isText(edge.from) && isText(edge.to) && known.has(edge.from) && known.has(edge.to) &&
      isOneOf(edge.kind, ["reference", "output", "draft", "relation"]) && isOptional(edge.label, isText);
    if (!valid) {
      return [];
    }
    const next = edge as unknown as CanvasEdge;
    const id = edgeIds.has(next.id) ? createId("edge") : next.id;
    edgeIds.add(id);
    return [id === next.id ? next : { ...next, id }];
  });
  const nodes = [...known.values()].map((node) => {
    if (!node.parentId || (known.get(node.parentId)?.kind === "frame" && node.kind !== "frame")) {
      return node;
    }
    const alone = { ...node };
    delete alone.parentId;
    return alone;
  });
  return { nodes, edges, skipped: value.nodes.length - nodes.length };
}

export interface ReadSnapshot {
  snapshot: CanvasSnapshot;
  /** 看不懂而略过的页数和节点数。大于 0 时要先告诉用户，确认前不能保存，否则略过的内容就没了 */
  skipped: { pages: number; nodes: number };
}

/** 读保存的内容。整体看不懂时返回 null，由调用者决定怎么办，不能当成空画布 */
export function readSnapshot(value: unknown): ReadSnapshot | null {
  if (!isRecord(value) || !Array.isArray(value.pages)) {
    return null;
  }
  const pages: CanvasPage[] = [];
  const pageIds = new Set<string>();
  let skippedNodes = 0;
  for (const item of value.pages) {
    const content = readNodesAndEdges(item);
    if (content && isRecord(item) && isText(item.id) && isText(item.name)) {
      const id = pageIds.has(item.id) ? createId("page") : item.id;
      pageIds.add(id);
      pages.push({ id, name: item.name, nodes: content.nodes, edges: content.edges });
      skippedNodes += content.skipped;
    }
  }
  if (pages.length === 0) {
    return null;
  }
  const viewports = Object.entries(isRecord(value.viewports) ? value.viewports : {}).flatMap(([pageId, view]): Array<[string, CanvasViewport]> => {
    if (!pageIds.has(pageId) || !isRecord(view) || !isNumber(view.x) || !isNumber(view.y) || !isNumber(view.zoom)) {
      return [];
    }
    return [[pageId, { x: clamp(view.x, -maxPosition, maxPosition), y: clamp(view.y, -maxPosition, maxPosition), zoom: clamp(view.zoom, zoomRange.min, zoomRange.max) }]];
  });
  return {
    snapshot: { pages, pageId: pages.find((page) => page.id === value.pageId)?.id ?? pages[0].id, viewports: Object.fromEntries(viewports) },
    skipped: { pages: value.pages.length - pages.length, nodes: skippedNodes },
  };
}

const newImageLimit = { width: 340, height: 300 };

/** 图片刚放上画布时的大小：按比例缩到合适，不放大 */
export function displaySize(width: number, height: number): { width: number; height: number } {
  const safeWidth = width > 0 ? width : 1024;
  const safeHeight = height > 0 ? height : 1024;
  const scale = Math.min(1, newImageLimit.width / safeWidth, newImageLimit.height / safeHeight);
  // 极窄长的图也至少留 1，否则存下去就读不回来
  return { width: Math.max(1, Math.round(safeWidth * scale)), height: Math.max(1, Math.round(safeHeight * scale)) };
}

/** 等图的位置有多大 */
export function slotSize(size: ImageSizeOption): { width: number; height: number } {
  const ratio = ratioForOption(size);
  return ratio.width > 0 && ratio.height > 0 ? displaySize(ratio.width * 420, ratio.height * 420) : { width: 280, height: 280 };
}

export function taskSizeLabel(size: ImageSizeOption, resolution: string): string {
  if (isCustomResolution(resolution)) {
    return resolution;
  }
  return resolution === "auto" ? imageSizeLabels[size] : `${imageSizeLabels[size]} · ${resolution}`;
}
