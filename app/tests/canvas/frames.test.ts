import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ReactFlow, ReactFlowProvider } from "@xyflow/react";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { CanvasViewContext } from "../../components/canvas/canvas-context";
import { toFlowNode } from "../../components/canvas/CanvasStage";
import { CanvasCommands } from "../../components/canvas/commands";
import type { CanvasFlow } from "../../components/canvas/commands";
import type { CanvasNode, FrameNode } from "../../components/canvas/document";
import { frameTitleScale } from "../../components/canvas/geometry";
import type { Box } from "../../components/canvas/geometry";
import { FrameBase, nodeTypes } from "../../components/canvas/nodes";
import { settleIntoFrames } from "../../components/canvas/operations";
import { imageNode, snapshotOf } from "../fixtures/canvas";
import { openTab, createWorld } from "./world";

/** 新加的分组框：标题不被节点盖住，也不在视野外面或浮着的工具下面，马上能改名和拖动 */
const world = createWorld();
type Rect = { left: number; top: number; right: number; bottom: number; width: number; height: number };
const rect = (left: number, top: number, width: number, height: number): Rect => ({ left, top, right: left + width, bottom: top + height, width, height });
const globals = globalThis as unknown as Record<string, unknown>;
const saved = Object.fromEntries(["window", "document"].map((name) => [name, globals[name]]));
let tools: Rect[] = [];

beforeEach(() => {
  tools = [];
  Object.assign(globals, {
    window: { innerHeight: 900, matchMedia: () => ({ matches: false }) },
    document: { querySelectorAll: () => tools.map((box) => ({ getBoundingClientRect: () => box })) },
  });
});
afterEach(() => void Object.assign(globals, saved));

/** 一块画布，和它现在的视角。moved 是之后移到的视角 */
const open = async (nodes: CanvasNode[], area: Rect, view = { x: 0, y: 0, zoom: 1 }) => {
  world.server.put(snapshotOf({ id: "p1", name: "第 1 页", nodes, edges: [] }));
  const session = await openTab();
  const commands = new CanvasCommands(session);
  const moved: Array<typeof view> = [];
  const now = () => moved.at(-1) ?? view;
  commands.stage = { getBoundingClientRect: () => area } as unknown as HTMLElement;
  commands.flow = {
    getZoom: () => now().zoom,
    screenToFlowPosition: ({ x, y }: { x: number; y: number }) => ({ x: (x - area.left - now().x) / now().zoom, y: (y - area.top - now().y) / now().zoom }),
    flowToScreenPosition: ({ x, y }: { x: number; y: number }) => ({ x: x * now().zoom + now().x + area.left, y: y * now().zoom + now().y + area.top }),
    setViewport: (next: typeof view) => { moved.push(next); return Promise.resolve(true); },
  } as unknown as CanvasFlow;
  const frame = (): FrameNode => session.store.page().nodes.find((node): node is FrameNode => node.kind === "frame" && session.store.get().selection.has(node.id))!;
  const title = () => commands.flow!.flowToScreenPosition({ x: frame().x, y: frame().y });
  return { commands, frame, moved, session, title };
};
const desktop = rect(320, 130, 742, 750);
const phone = rect(16, 170, 358, 504);

describe("新加的分组框看得见", () => {
  test("放得下时在视野中间，视角不动；内容占满视野也一样", async () => {
    for (const nodes of [[], [imageNode("a", { x: -500, y: -500, width: 2000, height: 2000 })]]) {
      const { commands, frame, moved, session } = await open(nodes, desktop);
      commands.addFrame();
      expect([frame().x, frame().y, frame().width, frame().height, moved]).toEqual([51, 165, 640, 420, []]);
      session.undo();
      expect([session.store.page().nodes.length, session.store.get().canUndo]).toEqual([nodes.length, false]);
    }
  });

  test("比手机屏幕宽：移到整个框都看得见", async () => {
    const { commands, frame, moved, title } = await open([], phone);
    commands.addFrame();
    expect(moved.length).toBe(1);
    expect(title().x).toBeGreaterThanOrEqual(phone.left);
    expect(title().y).toBeGreaterThanOrEqual(phone.top);
    const end = commands.flow!.flowToScreenPosition({ x: frame().x + frame().width, y: frame().y + frame().height });
    expect([end.x <= phone.right, end.y <= phone.bottom]).toEqual([true, true]);
  });

  test("标题在页切换按钮、小地图下面：让开；工具在别处时不动", async () => {
    const low = rect(288, 133, 650, 451); // 1280×600：640 宽的框正好在左上角开始
    for (const [tool, count] of [[rect(300, 145, 90, 36), 1], [rect(725, 148, 200, 150), 0]] as const) {
      const { commands, moved, title } = await open([], low);
      tools = [tool];
      commands.addFrame();
      expect(moved.length).toBe(count);
      expect(title().x < tool.right && title().x + 72 > tool.left && title().y < tool.bottom && title().y + 40 > tool.top).toBe(false);
    }
  });

  test("把选中的节点放进分组框，标题在视野外面时也移过去；看得见时不动", async () => {
    for (const [y, count] of [[10, 1], [200, 0]]) {
      const { commands, frame, moved, session, title } = await open([imageNode("a", { x: 200, y })], desktop);
      session.store.select(["a"]);
      commands.addFrame();
      expect([moved.length, session.store.page().nodes.find((node) => node.id === "a")?.parentId]).toEqual([count, frame().id]);
      expect(title().y).toBeGreaterThanOrEqual(desktop.top);
    }
  });
});

describe("分组框的层级", () => {
  const css = readFileSync(new URL("../../components/canvas/canvas.css", import.meta.url), "utf8");
  const layerOf = (selector: string): number => Number(css.split(/\r?\n/).find((line) => line.startsWith(`${selector} {`))?.match(/z-index: (-?\d+)/)?.[1]);
  const draw = async (nodes: CanvasNode[], selected = false, zoom = 1, draft?: Partial<Box>) => {
    const { session } = await open(nodes, desktop);
    const flow = createElement(ReactFlow, { nodes: nodes.map((node) => toFlowNode(node, selected, draft)), nodeTypes, width: 640 * zoom, height: 420 * zoom, fitView: true, fitViewOptions: { padding: 0 }, minZoom: 0.05 }); // 画布没有打开过时，库按内容算出缩放
    return renderToStaticMarkup(createElement(CanvasViewContext.Provider, { value: { session, editingId: null, setEditingId: () => undefined } }, flow));
  };

  test("标题在所有节点上面，底色和边框在所有节点下面；新加的在别的分组框上面", async () => {
    const frame: FrameNode = { id: "f", kind: "frame", title: "一组图", x: 0, y: 0, width: 640, height: 420 };
    const html = await draw([frame, imageNode("in", { parentId: "f" }), imageNode("out")]);
    const cards = html.split('class="react-flow__node ').slice(1);
    const inline = cards.filter((card) => !card.startsWith("react-flow__node-frame")).map((card) => Number(/z-index:(-?\d+)/.exec(card)?.[1]));
    expect(inline).toEqual([1, 1]);
    const card = cards.find((item) => item.startsWith("react-flow__node-frame"))!;
    expect(card).toContain("一组图");
    expect(card).not.toContain('class="canvas-frame"'); // 底色不能跟着标题到节点上面
    expect(layerOf(".canvas-flow .react-flow__node-frame")).toBeGreaterThan(Math.max(...inline));
    expect(layerOf(".canvas-flow .react-flow__node-frame.selected")).toBeGreaterThan(layerOf(".canvas-flow .react-flow__node-frame"));
    expect(layerOf(".canvas-frame")).toBeLessThan(Math.min(...inline));
  });

  test("选中的分组框：四角在节点上面，能拉动的四条边和底色一起在节点下面，不抢节点的连接点", async () => {
    const frame: FrameNode = { id: "f", kind: "frame", title: "一组图", x: 0, y: 0, width: 640, height: 420 };
    const controls = (html: string) => [...html.matchAll(/<div class="react-flow__resize-control([^"]*)"([^>]*)>/g)].map(([, name, rest]) => ({ name: `${name} `, hidden: /display:none/.test(rest) }));
    const above = controls(await draw([frame], true));
    expect(above.filter(({ hidden }) => !hidden).map(({ name }) => /\bhandle\b/.test(name))).toEqual([true, true, true, true]);
    expect(controls(await draw([frame], true, 0.07)).length).toBe(8); // 库连同藏起来的四条边一起画
    expect(controls(await draw([frame], true, 0.05))).toEqual([]); // 屏幕上只有 32 像素宽，四角会盖满标题
    expect(controls(await draw([frame], true, 0.2, { width: 160 })).length).toBe(8); // 正拖着一角拉窄，还没松手
    const below = (resizable: boolean) => controls(renderToStaticMarkup(createElement(ReactFlowProvider, null, createElement(FrameBase, { box: frame, resizable }))));
    expect(below(true).map(({ hidden, name }) => [/ (top|right|bottom|left) /.exec(name)?.[1], /\bline\b/.test(name), /\bnopan\b/.test(name), hidden]))
      .toEqual(["top", "right", "bottom", "left"].map((side) => [side, true, true, false]));
    expect(below(false)).toEqual([]);
    expect(controls(await draw([{ ...frame, locked: true }], true))).toEqual([]);
  });

  test("画布缩得很小时，选中的分组框标题放大，屏幕上至少有八成大；没选中的不变", async () => {
    const frame: FrameNode = { id: "f", kind: "frame", title: "一组图", x: 0, y: 0, width: 640, height: 420 };
    const titleOf = (html: string) => /<header[^>]*>/.exec(html)?.[0] ?? "";
    expect([1, 0.8, 0.4, 0.2].map((zoom) => Math.round(frameTitleScale(zoom) * zoom * 100) / 100)).toEqual([1, 0.8, 0.8, 0.8]);
    expect(titleOf(await draw([frame], true, 0.2))).toContain("scale(4)");
    for (const [selected, zoom] of [[false, 0.2], [true, 1]] as const) {
      expect(titleOf(await draw([frame], selected, zoom))).not.toContain("scale");
    }
  });

  test("放大后的标题碰到浮着的工具时，也让开", async () => {
    const { commands, moved } = await open([], desktop, { x: 200, y: 200, zoom: 0.4 });
    const at = commands.flow!.flowToScreenPosition({ x: 107.5, y: 227.5 }); // 新框的左上角
    tools = [rect(at.x + 45, at.y, 90, 36)]; // 原大小的标题在屏幕上宽 29，放大后宽 58
    commands.addFrame();
    expect(moved.length).toBe(1);
  });

  test("拖进分组框、移到最前最后不受影响：框仍然排在内容最前面", async () => {
    const { commands, frame, session } = await open([imageNode("a", { x: 100, y: 200 })], desktop);
    commands.addFrame();
    expect(session.store.page().nodes.map((node) => node.kind)).toEqual(["frame", "image"]);
    expect(settleIntoFrames(session.store.page(), ["a"]).nodes.find((node) => node.id === "a")?.parentId).toBe(frame().id);
  });
});
