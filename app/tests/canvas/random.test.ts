import { expect, jest, test } from "bun:test";
import type { CanvasNode, CanvasSnapshot } from "../../components/canvas/document";
import {
  addNodes, changePage, copyNodes, groupNodes, pasteNodes, placeNodes, reorderNodes, ungroupNodes,
} from "../../components/canvas/operations";
import type { Fragment, RunInput } from "../../components/canvas/operations";
import type { CanvasSession } from "../../components/canvas/session";
import type { PublicTask } from "../../lib/types";
import { publicImage, publicTask, snapshotOf } from "../fixtures/canvas";
import { saveCanvas } from "../../components/canvas/canvas-api";
import { FakeServer, advance, kinds, openTab, sleep, createWorld } from "./world";

const world = createWorld();
const run: RunInput = { prompt: "一只猫", mode: "text_to_image", size: "auto", resolution: "auto", quality: "", quantity: 2, modelId: "m", modelName: "模型", referenceIds: [] };
const blank = () => snapshotOf({ id: "p1", name: "第 1 页", nodes: [], edges: [] });
const maker = (seed: number) => { let value = seed * 7919 + 13; return (n: number) => { value = (value * 1103515245 + 12345) % 2147483648; return Math.floor((value / 2147483648) * n); }; };
const spinning = (session: CanvasSession) => kinds(session.store.get()).filter((kind) => kind === "task:running" || kind === "slot:loading").length;
const complete = (server: FakeServer, id: string, how: number) => {
  const task = server.tasks.get(id)!;
  if (task.status !== "processing") return;
  const images = [1, 2].map((n) => publicImage(`${id}_${n}`, { taskId: id }));
  if (how < 6) Object.assign(task, { status: "succeeded", images });
  else if (how < 8) Object.assign(task, { status: "succeeded", images: images.slice(1), errorMessage: "只生成了 1 / 2 张" });
  else Object.assign(task, { status: "failed", progressStage: "failed", errorMessage: "上游拒绝" });
};
const note = (id: string): CanvasNode => ({ id, kind: "note", x: 0, y: 0, width: 10, height: 10, text: id });
const ids = (snapshot: Pick<CanvasSnapshot, "pages">) => new Set(snapshot.pages.flatMap((page) => page.nodes.map((node) => node.id)));

test("一个标签页，随机编辑/生成/撤销/剪贴/断网：最后都存上了，撤销记录里没有一步在转圈", async () => {
  const problems: string[] = [];
  for (let seed = 1; seed <= 150; seed += 1) {
    jest.clearAllTimers();
    const random = maker(seed);
    const server = (world.server = new FakeServer());
    server.put(blank());
    const session = await openTab();
    let faults = true;
    server.before = async (call) => {
      if (call.method === "PUT" || call.method === "GET") await sleep(random(300));
      const luck = random(12);
      if (!faults) return undefined;
      return luck === 0 ? "drop" : luck === 1 ? new Response("<html>", { status: 502 }) : undefined;
    };
    server.after = () => (faults && random(12) === 0 ? "drop" : undefined);
    let count = 0;
    let clip: Fragment | null = null;
    const pending: Array<Promise<unknown>> = [];
    const pick = () => session.store.page().nodes.filter(() => random(3) === 0).map((node) => node.id);
    const edit = (change: Parameters<typeof changePage>[2]) => session.store.edit((pages) => changePage(pages, session.store.page().id, change));
    for (let step = 0; step < 60; step += 1) {
      const action = random(12);
      if (action === 0 && count < 5) {
        const id = `task_${(count += 1)}`;
        pending.push(session.submit(run, { x: 0, y: 0 }, async () => { await sleep(random(700)); server.tasks.set(id, publicTask("processing", { id }) as PublicTask); return { ...server.tasks.get(id)! }; }, () => undefined));
        await advance(700); // 没有编号时的操作另有测试
      } else if (action === 1) session.store.select(pick());
      else if (action === 2) session.store.undo();
      else if (action === 3) session.store.redo();
      else if (action === 4) edit((page) => placeNodes(page, new Map(pick().map((id) => [id, { x: random(500), y: random(500) }]))));
      else if (action === 5) edit((page) => groupNodes(page, pick())?.page ?? page);
      else if (action === 6) edit((page) => ungroupNodes(page, page.nodes.filter((node) => node.kind === "frame").map((node) => node.id)).page);
      else if (action === 7) { const chosen = pick(); clip = copyNodes(session.store.page(), chosen); if (random(2)) session.remove(chosen); }
      else if (action === 8 && clip) { const fragment = clip; session.store.edit((pages) => pasteNodes(pages, session.store.page().id, fragment, { x: 9, y: 9 }).pages); }
      else if (action === 9) edit((page) => reorderNodes(page, pick(), "front"));
      else if (action === 10) { const running = [...server.tasks.values()].filter((task) => task.status === "processing"); if (running.length) { if (random(4) === 0) pending.push(session.stopTask(running[0].id)); else complete(server, running[0].id, random(10)); } }
      else edit((page) => addNodes(page, [note(`n${step}`)]));
      await advance(random(1_500));
    }
    faults = false;
    for (const id of server.tasks.keys()) complete(server, id, random(10));
    await advance(60_000, 100);
    await Promise.all(pending);
    const fail = (text: string) => problems.push(`seed ${seed}: ${text}`);
    if (session.get().save.state !== "saved") fail(`保存状态 ${session.get().save.state}`);
    if (JSON.stringify((server.row().snapshot as CanvasSnapshot).pages) !== JSON.stringify(session.store.get().pages)) fail("服务器和页面不一致");
    if (server.mostSaves > 1) fail("同时有两个保存请求");
    if (spinning(session)) fail("还在转圈");
    if (session.get().tasks.length) fail("任务列表没有清空");
    while (session.store.undo()) if (spinning(session)) fail("撤销到转圈的一步");
    while (session.store.redo()) if (spinning(session)) fail("重做到转圈的一步");
    session.detach();
  }
  expect(problems.slice(0, 12)).toEqual([]);
}, 60_000);

test("两个标签页，随机编辑/生成/断网/选择冲突：用户加的便签和自己发起的结果不会无声消失", async () => {
  const problems: string[] = [];
  let conflicts = 0;
  let adopted = 0;
  for (let seed = 1; seed <= 200; seed += 1) {
    jest.clearAllTimers();
    const random = maker(seed);
    const server = (world.server = new FakeServer());
    server.put(blank());
    const flying = [0, 0];
    let most = 0;
    const tabs: CanvasSession[] = [];
    for (const index of [0, 1]) {
      tabs.push(await openTab({ save: async (canvas) => { flying[index] += 1; most = Math.max(most, flying[index]); try { return await saveCanvas(canvas); } finally { flying[index] -= 1; } } }));
    }
    let faults = true;
    server.before = async () => {
      await sleep(random(400));
      const luck = random(14);
      return !faults ? undefined : luck === 0 ? "drop" : luck === 1 ? new Response("<html>", { status: 502 }) : undefined;
    };
    server.after = () => (faults && random(14) === 0 ? "drop" : undefined);
    const mine: Array<Set<string>> = [new Set(), new Set()];
    const own: Array<Set<string>> = [new Set(), new Set()];
    const pending: Array<Promise<unknown>> = [];
    let count = 0;
    const seenNotices = ["", ""];
    const settleConflicts = async () => {
      for (const [index, tab] of tabs.entries()) {
        if (tab.get().save.state === "conflict") {
          conflicts += 1;
          const choice = (["mine", "both", "latest"] as const)[random(3)];
          const other = 1 - index;
          await advance(0);
          const choosing = tab.resolveConflict(choice);
          await advance(1_500);
          await choosing;
          if (choice === "latest" && tab.get().save.state !== "conflict") { mine[index].clear(); own[index].clear(); }
          if (choice === "mine" && tab.get().save.state !== "conflict") { mine[other].clear(); own[other].clear(); }
        }
      }
    };
    for (let step = 0; step < 40; step += 1) {
      const index = random(2);
      const tab = tabs[index];
      const action = random(6);
      if (action <= 1) {
        const id = `note_${index}_${step}`;
        mine[index].add(id);
        tab.store.edit((pages) => changePage(pages, tab.store.page().id, (page) => addNodes(page, [note(id)])));
      } else if (action === 2 && count < 4) {
        const id = `task_${(count += 1)}`;
        own[index].add(id);
        pending.push(tab.submit(run, { x: 0, y: 0 }, async () => { await sleep(random(600)); server.tasks.set(id, publicTask("processing", { id }) as PublicTask); return { ...server.tasks.get(id)! }; }, () => undefined));
        await advance(700);
      } else if (action === 3) {
        const running = [...server.tasks.values()].find((task) => task.status === "processing");
        if (running) complete(server, running.id, 0);
      } else if (action === 4) tab.store.rememberViewport(tab.store.page().id, { x: step, y: index, zoom: 1 });
      await advance(random(2_500));
      for (const [position, item] of tabs.entries()) { const text = item.get().flash; if (text !== seenNotices[position]) { seenNotices[position] = text; if (text.includes("已换成最新")) adopted += 1; } }
      if (random(3) === 0) await settleConflicts();
    }
    faults = false;
    for (const id of server.tasks.keys()) complete(server, id, 0);
    for (let round = 0; round < 6; round += 1) { await advance(15_000, 100); await settleConflicts(); }
    await advance(30_000, 100);
    await Promise.all(pending);
    const fail = (text: string) => problems.push(`seed ${seed}: ${text}`);
    if (most > 1) fail("一个标签页同时有两个保存请求");
    const saved = server.row().snapshot as CanvasSnapshot;
    for (const [index, tab] of tabs.entries()) {
      if (tab.get().save.state === "conflict") continue;
      if (tab.get().save.state !== "saved") fail(`标签页 ${index} 保存状态 ${tab.get().save.state}`);
      const present = ids(saved);
      for (const id of mine[index]) if (!present.has(id)) fail(`标签页 ${index} 的便签 ${id} 不见了`);
      const images = new Set(saved.pages.flatMap((page) => page.nodes.flatMap((node) => (node.kind === "image" ? [node.taskId] : []))));
      for (const id of own[index]) if (!images.has(id)) fail(`标签页 ${index} 发起的 ${id} 没有结果图`);
      if (spinning(tab)) fail(`标签页 ${index} 还在转圈`);
    }
    for (const page of saved.pages) {
      const places = page.nodes.flatMap((node) => (node.kind === "image" ? [node.imageId] : []));
      if (new Set(places).size !== places.length) fail(`同一页放了两份：${places.join()}`);
    }
    tabs.forEach((tab) => tab.detach());
  }
  console.log(`冲突 ${conflicts} 次，自动载入 ${adopted} 次`);
  expect(problems.slice(0, 12)).toEqual([]);
}, 100_000);
