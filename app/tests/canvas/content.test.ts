import { describe, expect, test } from "bun:test";
import { canTakeLatest } from "../../components/canvas/compare";
import { displaySize, readSnapshot } from "../../components/canvas/document";
import type { CanvasNode, CanvasPage, CanvasSnapshot } from "../../components/canvas/document";
import { unionBox } from "../../components/canvas/geometry";
import {
  addNodes, alignNodes, changePage, connect, createRun, finishTask, groupNodes, lockNodes, placeNodes, removeNodes, removePage, settleIntoFrames, uploadedImageNode,
} from "../../components/canvas/operations";
import type { RunInput } from "../../components/canvas/operations";
import { selectedTask } from "../../components/canvas/references";
import { CanvasStore } from "../../components/canvas/store";
import { imageNode, publicImage, slotNode, snapshotOf, taskNode, waitingPage } from "../fixtures/canvas";

const reload = (value: unknown): CanvasSnapshot => readSnapshot(JSON.parse(JSON.stringify(value)))!.snapshot;
const page = (nodes: CanvasNode[], edges: CanvasPage["edges"] = [], id = "p1"): CanvasPage => ({ id, name: "第 1 页", nodes, edges });
const run: RunInput = { prompt: "x", mode: "image_to_image", size: "auto", resolution: "auto", quality: "", quantity: 1, modelId: "m", modelName: "模型", referenceIds: ["a"] };
const note = (id: string, extra: object = {}): CanvasNode => ({ id, kind: "note", x: 0, y: 0, width: 10, height: 10, text: "", ...extra }) as CanvasNode;

describe("被人构造过的内容", () => {
  test("图片地址里夹制表符或换行：浏览器会去掉它们，变成别的网站", () => {
    const urls = ["/\t/evil.example/x.png", "/\n/evil.example/x.png", "/\r\\evil.example/x.png"];
    for (const url of urls) expect(new URL(url, "https://img.example").host).toBe("evil.example"); // 浏览器的解析规则
    expect(urls.map((url) => reload(snapshotOf(page([imageNode("a", { url })]))).pages[0].nodes.length)).toEqual([0, 0, 0]);
  });

  test("两页编号相同：删掉其中一页不应让画布崩溃或删光", () => {
    const store = new CanvasStore(reload({ pages: [page([note("a")]), page([note("b")])], pageId: "p1", viewports: {} }));
    expect(() => store.edit((pages) => removePage(pages, "p1"))).not.toThrow();
    expect(store.get().pages.length).toBeGreaterThan(0);
  });

  test("坐标极大：在它旁边生成，存出去再读回来节点应当还在", () => {
    const start = reload(snapshotOf(page([imageNode("a", { x: 1e308, width: 1e308 })])));
    if (start.pages[0].nodes.length === 0) return; // 读的时候就拒绝也算对
    const next = createRun(start.pages[0], run, { x: 0, y: 0 }).page;
    expect(reload(snapshotOf(next)).pages[0].nodes.length).toBe(next.nodes.length);
  });

  test("节点很多（5 MB 以内）：全选对齐、分组不报错", () => {
    const boxes = Array.from({ length: 75_000 }, (_, index) => ({ x: index, y: 0, width: 1, height: 1 }));
    expect(() => unionBox(boxes)).not.toThrow();
  });

  test("连线编号重复：读进来以后应当唯一（React 和 React Flow 都按编号认）", () => {
    const edges = ["a", "b"].map((to) => ({ id: "e", from: "c", to, kind: "relation" as const }));
    const read = reload(snapshotOf(page([note("a"), note("b"), note("c")], edges))).pages[0].edges;
    expect(new Set(read.map((edge) => edge.id)).size).toBe(read.length);
  });

  test("一代接一代的长链（5 MB 以内）：选中最后一个节点不报错、不卡死", () => {
    const count = 6_000;
    const nodes: CanvasNode[] = [];
    const edges: CanvasPage["edges"] = [];
    for (let index = 0; index < count; index += 1) {
      nodes.push(taskNode(`t${index}`, { taskId: `k${index}`, status: "succeeded" }), imageNode(`i${index}`, { taskId: `k${index}` }));
      if (index > 0) edges.push({ id: `e${index}`, from: `i${index - 1}`, to: `t${index}`, kind: "reference" });
    }
    const content = JSON.stringify(snapshotOf(page(nodes, edges)));
    expect(content.length).toBeLessThan(5 * 1024 * 1024);
    const start = performance.now();
    expect(selectedTask(reload(JSON.parse(content)).pages[0], new Set([`t${count - 1}`]))?.depth).toBe(count);
    expect(performance.now() - start).toBeLessThan(1_000);
  });

  test("环形、指向自己、指向不存在的分组：都能读，互相引用的任务不会死循环", () => {
    const frame = (id: string, parentId?: string) => ({ id, kind: "frame", title: "", x: 0, y: 0, width: 9, height: 9, parentId }) as CanvasNode;
    const read = reload(snapshotOf(page([frame("f", "g"), frame("g", "f"), frame("h", "h"), note("n", { parentId: "n" }), note("m", { parentId: "gone" })])));
    expect(read.pages[0].nodes.map((node) => node.parentId)).toEqual([undefined, undefined, undefined, undefined, undefined]);
    const loop = page([taskNode("t1", { taskId: "k1" }), imageNode("i1", { taskId: "k1" }), taskNode("t2", { taskId: "k2" }), imageNode("i2", { taskId: "k2" })], [
      { id: "1", from: "i1", to: "t2", kind: "reference" }, { id: "2", from: "i2", to: "t1", kind: "reference" }]);
    expect(selectedTask(loop, new Set(["t1"]))?.depth).toBeLessThan(10);
  });

  test("随机改坏的内容：不报错，读出来再存、再读，一模一样", () => {
    let seed = 7;
    const random = (n: number) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
    const junk = [null, undefined, -1, 0, 1e400, "", "x", () => [], () => ({}), true, "__proto__", 1e308, "constructor"];
    for (let round = 0; round < 3_000; round += 1) {
      const value = JSON.parse(JSON.stringify({ ...snapshotOf(waitingPage(), { ...waitingPage("p2"), nodes: [imageNode("a"), note("n")] }), viewports: { p1: { x: 0, y: 0, zoom: 1 } } })) as unknown;
      for (let hits = 0; hits < 3; hits += 1) {
        let target = value as Record<string, unknown>;
        for (let depth = random(5); depth > 0; depth -= 1) {
          const keys = Object.keys(target);
          const next = target[keys[random(Math.max(1, keys.length))]];
          if (next && typeof next === "object") target = next as Record<string, unknown>;
        }
        const keys = [...Object.keys(target), "constructor", "parentId"];
        target[keys[random(keys.length)]] = ((value) => (typeof value === "function" ? value() : value))(junk[random(junk.length)]);
      }
      const read = readSnapshot(JSON.parse(JSON.stringify(value)))?.snapshot;
      if (read) {
        new CanvasStore(read).snapshot();
        expect(JSON.stringify(reload(read))).toBe(JSON.stringify(read));
      }
    }
  });
});

describe("自己存出去的内容，自己要读得回来", () => {
  test("极窄长的图：放上画布、保存、重新打开后应当还在", () => {
    const uploaded = uploadedImageNode({ imageId: "i", url: "/api/files/i.png", name: "分割线", width: 5000, height: 4 }, { x: 0, y: 0, ...displaySize(5000, 4) });
    const generated = finishTask([waitingPage()], { id: "task_1", images: [publicImage("i1", { pixelWidth: 6000, pixelHeight: 8 }), publicImage("i2")], errorMessage: null })[0];
    expect(reload(snapshotOf(addNodes(page([]), [uploaded]))).pages[0].nodes.length).toBe(1);
    expect(reload(snapshotOf(generated)).pages[0].nodes.length).toBe(3);
  });

  test("视角超出范围时收回来，画布才画得出来", () => {
    const views = (view: object) => readSnapshot({ ...snapshotOf(page([note("a")])), viewports: { p1: view, gone: { x: 0, y: 0, zoom: 1 } } })!.snapshot.viewports;
    expect(views({ x: 1e308, y: -1e308, zoom: 1e-300 })).toEqual({ p1: { x: 1_000_000, y: -1_000_000, zoom: 0.05 } });
    expect(views({ x: 1, y: 2, zoom: 0 })).toEqual({ p1: { x: 1, y: 2, zoom: 0.05 } });
    expect(views({ x: "1", y: 2, zoom: 1 })).toEqual({});
  });

  test("界面给出 NaN 坐标时，不应存出一个下次就读不到的节点", () => {
    const moved = changePage([page([imageNode("a")])], "p1", (item) => placeNodes(item, new Map([["a", { x: NaN }]])));
    expect(reload(snapshotOf(...moved)).pages[0].nodes.length).toBe(1);
  });
});

describe("分组和锁定", () => {
  test("锁住分组框后按删除：框留下，里面的内容不应被删掉", () => {
    const grouped = groupNodes(page([imageNode("a"), imageNode("b", { x: 300 })]), ["a", "b"])!;
    const locked = lockNodes(grouped.page, [grouped.frameId], true);
    expect(removeNodes(locked, [grouped.frameId]).nodes.length).toBe(3);
  });

  test("分组框锁住后，在框里挪一下里面的节点：仍然属于这个框", () => {
    const grouped = groupNodes(page([imageNode("a"), imageNode("b", { x: 300 })]), ["a", "b"])!;
    const locked = lockNodes(grouped.page, [grouped.frameId], true);
    const inner = locked.nodes.find((node) => node.id === "a")!;
    const moved = settleIntoFrames(placeNodes(locked, new Map([["a", { x: inner.x + 1 }]])), ["a"]);
    expect(moved.nodes.find((node) => node.id === "a")?.parentId).toBe(grouped.frameId);
  });

  test("几何正常时的对齐和分组不改变页面坐标以外的东西", () => {
    const start = page([imageNode("a"), imageNode("b", { x: 250, y: 40 })]);
    expect(alignNodes(start, ["a", "b"], "top").nodes.map((node) => node.y)).toEqual([0, 0]);
  });
});

describe("能不能自动载入最新：用户的改动一个都不能漏", () => {
  const saved = [waitingPage()];
  const images = [publicImage("i1"), publicImage("i2")];
  const local = finishTask(saved, { id: "task_1", images, errorMessage: null });
  const more = finishTask(saved, { id: "task_1", images: [...images, publicImage("i3")], errorMessage: null });
  const change = (pages: CanvasPage[], how: (item: CanvasPage) => CanvasPage) => changePage(pages, "p1", how);

  // 最常见的情形：两个标签页都放好了图，另一边先保存；这边放好图以后用户又动了一下
  const lost = (mine: CanvasPage[], latest: CanvasPage[]) => canTakeLatest({ untouched: latest, local: mine, latest, needed: ["task_1"] });
  test("锁定刚生成的图", () => {
    expect(lost(change(local, (item) => lockNodes(item, ["s1"], true)), local)).toBe(false);
  });
  test("把刚生成的图以中心为准放大一倍", () => {
    const node = local[0].nodes[1];
    const bigger = { x: node.x - node.width / 2, y: node.y - node.height / 2, width: node.width * 2, height: node.height * 2 };
    expect(lost(change(local, (item) => placeNodes(item, new Map([["s1", bigger]]))), local)).toBe(false);
  });
  test("多出来的图被用户挪走，或者从别的节点连线过去", () => {
    const extra = more[0].nodes[3].id;
    expect(lost(change(more, (item) => placeNodes(item, new Map([[extra, { x: 9_999 }]]))), more)).toBe(false);
    expect(lost(change(more, (item) => connect(item, "s1", extra)), more)).toBe(false);
  });
  test("别处已经放好了图、又被用户删掉一张：要问", () => {
    expect(canTakeLatest({ untouched: local, local, latest: change(local, (item) => removeNodes(item, ["s2"])), needed: ["task_1"] })).toBe(false);
  });
});

describe("读内容时的检查", () => {
  const readNodes = (...nodes: object[]) => readSnapshot({ pages: [{ id: "p1", name: "第 1 页", nodes, edges: [] }], pageId: "p1", viewports: {} })!;

  test("图片地址只认本站图片接口：带 .. 的、别的接口、别的网站都不要", () => {
    for (const url of ["/api/files/../auth/logout", "/api/files/a/%2e%2e/b", "/api/files/a/%2E./b", "/api/auth/logout", "/files/a.png", "https://evil.example/a.png", "//evil.example/a.png", "/api/files/a.png?x=1"]) {
      expect([url, readNodes(imageNode("a", { url })).snapshot.pages[0].nodes.length]).toEqual([url, 0]);
    }
    expect(readNodes(imageNode("a", { url: "/api/files/2026/12/a%20b.png" })).snapshot.pages[0].nodes.length).toBe(1);
  });

  test("坐标和大小有上限", () => {
    const [node] = readNodes(imageNode("a", { x: 1e300, y: -1e300, width: 1e9, height: 0.001 })).snapshot.pages[0].nodes;
    expect([node.x, node.y, node.width, node.height]).toEqual([1_000_000, -1_000_000, 20_000, 1]);
  });

  test("locked 不是真假值、位置不知道放第几张的，算看不懂", () => {
    expect(readNodes({ ...imageNode("a"), locked: "yes" }).skipped.nodes).toBe(1);
    expect(readNodes({ ...imageNode("a"), locked: true }).skipped.nodes).toBe(0);
    for (const place of [0, 1, 2, 3]) {
      expect(readNodes({ ...slotNode("s1"), place }).skipped.nodes).toBe(0);
    }
    for (const place of [undefined, -1, 0.5, 4, "0"]) {
      expect(readNodes({ ...slotNode("s1"), place }).skipped.nodes).toBe(1);
    }
  });

  test("记着的当前页已经不在了：回到第一页", () => {
    const read = readSnapshot({ pages: [{ id: "p1", name: "一", nodes: [], edges: [] }, { id: "p2", name: "二", nodes: [], edges: [] }], pageId: "gone", viewports: {} });
    expect(read?.snapshot.pageId).toBe("p1");
  });
});
