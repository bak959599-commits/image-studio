import type { CanvasPage, CanvasSnapshot, ImageNode, SlotNode, TaskNode } from "../../components/canvas/document";
import type { PublicImage, PublicTask } from "../../lib/types";

export const imageNode = (id: string, extra: Partial<ImageNode> = {}): ImageNode => ({
  id, kind: "image", x: 0, y: 0, width: 200, height: 200, imageId: `img_${id}`, origin: "source", taskId: null, prompt: id, url: `/api/files/${id}.png`,
  pixelWidth: 1024, pixelHeight: 1024, ...extra,
});

export const taskNode = (id: string, extra: Partial<TaskNode> = {}): TaskNode => ({
  id, kind: "task", x: 0, y: 0, width: 360, height: 224, taskId: "task_1", status: "running", error: "", title: "标题", prompt: "提示词", mode: "text_to_image",
  size: "auto", resolution: "auto", quality: "", quantity: 2, modelId: null, modelName: "模型", referenceCount: 0, outputCount: 2, branchCount: 0, ...extra,
});

/** 放第几张图按编号里的数字：s1、s3 放第一张，s2、s4 放第二张 */
export const slotNode = (id: string, extra: Partial<SlotNode> = {}): SlotNode => ({
  id, kind: "slot", x: 436, y: 0, width: 280, height: 280, taskId: "task_1", place: (Number(/\d+$/.exec(id)?.[0] ?? 1) + 1) % 2, status: "loading", error: "", label: id, ...extra,
});

/** 一个等两张图的任务 */
export const waitingPage = (id = "p1"): CanvasPage => ({
  id, name: "第 1 页",
  nodes: [taskNode("t"), slotNode("s1"), slotNode("s2", { x: 754 })],
  edges: [
    { id: "e1", from: "t", to: "s1", kind: "output", label: "生成结果" },
    { id: "e2", from: "t", to: "s2", kind: "output" },
  ],
});

export const snapshotOf = (...pages: CanvasPage[]): CanvasSnapshot => ({ pages, pageId: pages[0].id, viewports: {} });

export const publicImage = (id: string, extra: Partial<PublicImage> = {}): PublicImage =>
  ({ id, taskId: "task_1", url: `/api/files/${id}.png`, width: 1024, height: 1024, pixelWidth: 1024, pixelHeight: 1024, prompt: "提示词", ...extra }) as PublicImage;

export const publicTask = (status: PublicTask["status"], extra: Partial<PublicTask> = {}): PublicTask =>
  ({ id: "task_1", status, progressStage: null, errorMessage: null, images: [], prompt: "提示词", ...extra }) as PublicTask;
