/** 随机交错：慢提交、冲突、剪贴、换账号、登录过期。来自逻辑复审的 r7，只改了接口名 */
import { expect, jest, test } from "bun:test";
import { saveCanvas } from "../../components/canvas/canvas-api";
import type { CanvasNode, CanvasPage, CanvasSnapshot } from "../../components/canvas/document";
import { addNodes, changePage, copyNodes, pasteNodes, placeNodes } from "../../components/canvas/operations";
import type { Fragment, RunInput } from "../../components/canvas/operations";
import type { CanvasSession } from "../../components/canvas/session";
import type { PublicTask } from "../../lib/types";
import { publicImage, publicTask, snapshotOf } from "../fixtures/canvas";
import { FakeServer, advance, kinds, openTab, sleep, createWorld } from "./world";

const world = createWorld();
const run: RunInput = { prompt: "一只猫", mode: "text_to_image", size: "auto", resolution: "auto", quality: "", quantity: 2, modelId: "m", modelName: "模型", referenceIds: [] };
const blank = (id: string): CanvasPage => ({ id, name: id, nodes: [], edges: [] });
const maker = (seed: number) => { let value = seed * 7919 + 13; return (n: number) => { value = (value * 1103515245 + 12345) % 2147483648; return Math.floor((value / 2147483648) * n); }; };
const spinning = (session: CanvasSession) => kinds(session.store.get()).filter((kind) => kind === "task:running" || kind === "slot:loading").length;
const note = (id: string): CanvasNode => ({ id, kind: "note", x: 0, y: 0, width: 10, height: 10, text: id });
const complete = (server: FakeServer, id: string) => { const task = server.tasks.get(id)!; if (task.status === "processing") Object.assign(task, { status: "succeeded", images: [1, 2].map((n) => publicImage(`${id}_${n}`, { taskId: id })) }); };

/** 两个标签页，提交要 0–6 秒才有答复；冲突时只选“两份都留”（选别的本来就会丢一边）。最后自己发起的每个任务两张不同的图都要在 */
test("【F3】慢提交 + 冲突只选“两份都留”：自己发起的结果、自己加的便签都在", async () => {
  const problems: string[] = [];
  let conflicts = 0;
  for (let seed = 1; seed <= 250; seed += 1) {
    jest.clearAllTimers();
    const random = maker(seed);
    const server = (world.server = new FakeServer());
    server.put(snapshotOf(blank("p1"), blank("p2")));
    const tabs = [await openTab({ save: saveCanvas }), await openTab({ save: saveCanvas })];
    server.before = async () => { await sleep(random(400)); return undefined; };
    const mine: Array<Set<string>> = [new Set(), new Set()];
    const own: Array<Set<string>> = [new Set(), new Set()];
    const pending: Array<Promise<unknown>> = [];
    let count = 0;
    const settle = async () => {
      for (const tab of tabs) if (tab.get().save.state === "conflict") { conflicts += 1; const choosing = tab.resolveConflict("both"); await advance(1_500); await choosing; }
    };
    for (let step = 0; step < 24; step += 1) {
      const index = random(2);
      const tab = tabs[index];
      const action = random(7);
      if (action <= 1) { const id = `note_${index}_${step}`; mine[index].add(id); tab.store.edit((pages) => changePage(pages, tab.store.page().id, (page) => addNodes(page, [note(id)]))); }
      else if (action === 2 && count < 4) {
        const id = `task_${(count += 1)}`;
        own[index].add(id);
        pending.push(tab.submit(run, { x: 0, y: 0 }, async () => { await sleep(random(6_000)); server.tasks.set(id, publicTask("processing", { id, quantity: 2 }) as PublicTask); return { ...server.tasks.get(id)! }; }, () => undefined));
      } else if (action === 3) { const running = [...server.tasks.values()].find((task) => task.status === "processing"); if (running) complete(server, running.id); }
      else if (action === 4) tab.store.openPage(tab.store.get().pages[random(tab.store.get().pages.length)].id);
      else if (action === 5) { const node = tab.store.page().nodes[0]; if (node) tab.store.edit((pages) => changePage(pages, tab.store.page().id, (page) => placeNodes(page, new Map([[node.id, { x: random(900) }]])))); }
      await advance(random(2_500));
      if (random(3) === 0) await settle();
    }
    for (let round = 0; round < 8; round += 1) { await advance(8_000, 100); await settle(); for (const id of server.tasks.keys()) complete(server, id); }
    await advance(20_000, 100);
    await Promise.all(pending);
    const fail = (text: string) => problems.push(`seed ${seed}: ${text}`);
    const saved = server.row().snapshot as CanvasSnapshot;
    const present = new Set(saved.pages.flatMap((page) => page.nodes.map((node) => node.id)));
    for (const [index, tab] of tabs.entries()) {
      if (tab.get().save.state !== "saved") { if (tab.get().save.state !== "conflict") fail(`标签页 ${index} ${tab.get().save.state}`); continue; }
      for (const id of mine[index]) if (!present.has(id)) fail(`标签页 ${index} 的便签 ${id} 不见了`);
      for (const id of own[index]) {
        const images = new Set(saved.pages.flatMap((page) => page.nodes.flatMap((node) => (node.kind === "image" && node.taskId === id ? [node.imageId] : [])))).size;
        if (images !== 2) fail(`标签页 ${index} 发起的 ${id} 有 ${images} 张图`);
      }
      if (spinning(tab)) fail(`标签页 ${index} 还在转圈`);
    }
    tabs.forEach((tab) => tab.close());
  }
  console.log(`F3 冲突 ${conflicts} 次，有问题 ${new Set(problems.map((text) => text.split(":")[0])).size} / 250 轮`);
  expect(problems.slice(0, 8)).toEqual([]);
}, 100_000);

/** 两个标签页，提交要 0–6 秒才有答复；冲突时只选“两份都留”（选别的本来就会丢一边）。最后自己发起的每个任务两张不同的图都要在 */
test("【F5】同 F3，但很少编辑、常有任务完成：更容易撞上“这里没改过，但有提交在途中”", async () => {
  const problems: string[] = [];
  let conflicts = 0;
  for (let seed = 1; seed <= 400; seed += 1) {
    jest.clearAllTimers();
    const random = maker(seed + 5_000);
    const server = (world.server = new FakeServer());
    server.put(snapshotOf(blank("p1"), blank("p2")));
    const tabs = [await openTab({ save: saveCanvas }), await openTab({ save: saveCanvas })];
    server.before = async () => { await sleep(random(400)); return undefined; };
    const mine: Array<Set<string>> = [new Set(), new Set()];
    const own: Array<Set<string>> = [new Set(), new Set()];
    const pending: Array<Promise<unknown>> = [];
    let count = 0;
    const settle = async () => {
      for (const tab of tabs) if (tab.get().save.state === "conflict") { conflicts += 1; const choosing = tab.resolveConflict("both"); await advance(1_500); await choosing; }
    };
    for (let step = 0; step < 24; step += 1) {
      const index = random(2);
      const tab = tabs[index];
      const action = [0, 2, 2, 3, 3, 3, 4][random(7)];
      if (action <= 1 && index === 0) { const id = `note_${index}_${step}`; mine[index].add(id); tab.store.edit((pages) => changePage(pages, tab.store.page().id, (page) => addNodes(page, [note(id)]))); }
      else if (action === 2 && count < 4) {
        const id = `task_${(count += 1)}`;
        own[index].add(id);
        pending.push(tab.submit(run, { x: 0, y: 0 }, async () => { await sleep(random(6_000)); server.tasks.set(id, publicTask("processing", { id, quantity: 2 }) as PublicTask); return { ...server.tasks.get(id)! }; }, () => undefined));
      } else if (action === 3) { const running = [...server.tasks.values()].find((task) => task.status === "processing"); if (running) complete(server, running.id); }
      else if (action === 4) tab.store.openPage(tab.store.get().pages[random(tab.store.get().pages.length)].id);
      else if (action === 5) { const node = tab.store.page().nodes[0]; if (node) tab.store.edit((pages) => changePage(pages, tab.store.page().id, (page) => placeNodes(page, new Map([[node.id, { x: random(900) }]])))); }
      await advance(random(2_500));
      if (random(3) === 0) await settle();
    }
    for (let round = 0; round < 8; round += 1) { await advance(8_000, 100); await settle(); for (const id of server.tasks.keys()) complete(server, id); }
    await advance(20_000, 100);
    await Promise.all(pending);
    const fail = (text: string) => problems.push(`seed ${seed}: ${text}`);
    const saved = server.row().snapshot as CanvasSnapshot;
    const present = new Set(saved.pages.flatMap((page) => page.nodes.map((node) => node.id)));
    for (const [index, tab] of tabs.entries()) {
      if (tab.get().save.state !== "saved") { if (tab.get().save.state !== "conflict") fail(`标签页 ${index} ${tab.get().save.state}`); continue; }
      for (const id of mine[index]) if (!present.has(id)) fail(`标签页 ${index} 的便签 ${id} 不见了`);
      for (const id of own[index]) {
        const images = new Set(saved.pages.flatMap((page) => page.nodes.flatMap((node) => (node.kind === "image" && node.taskId === id ? [node.imageId] : [])))).size;
        if (images !== 2) fail(`标签页 ${index} 发起的 ${id} 有 ${images} 张图`);
      }
      if (spinning(tab)) fail(`标签页 ${index} 还在转圈`);
    }
    tabs.forEach((tab) => tab.close());
  }
  console.log(`F5 冲突 ${conflicts} 次，有问题 ${new Set(problems.map((text) => text.split(":")[0])).size} / 400 轮`);
  expect(problems.slice(0, 8)).toEqual([]);
}, 100_000);

/** 一个标签页：提交没答复时也随便删、剪切、粘贴（可以换页）、撤销，还会换账号、登录过期、离开再回来。没有丢掉位置的任务，图要齐、不重复 */
test("【F4】提交途中随意操作、换账号、登录过期、离开再回来", async () => {
  const problems: string[] = [];
  for (let seed = 1; seed <= 250; seed += 1) {
    jest.clearAllTimers();
    const random = maker(seed + 1_000);
    const server = (world.server = new FakeServer());
    server.put(snapshotOf(blank("p1"), blank("p2")));
    server.put(snapshotOf(blank("other")), 1, "u2");
    const theirs = JSON.stringify(server.row("u2"));
    const session = await openTab();
    server.before = async (call) => {
      await sleep(random(300));
      if (call.url.startsWith("/api/generation-tasks/") && server.user === "u2") return new Response(JSON.stringify({ error: "无权访问该任务" }), { status: 403 });
      return random(15) === 0 ? "drop" : undefined;
    };
    server.after = () => (random(15) === 0 ? "drop" : undefined);
    let count = 0;
    let clip: Fragment | null = null;
    let copied = false;
    const pending: Array<Promise<unknown>> = [];
    const page = () => session.store.page();
    for (let step = 0; step < 50; step += 1) {
      const action = random(12);
      const pick = page().nodes.filter(() => random(3) === 0).map((node) => node.id);
      if (action === 0 && count < 4 && server.user === "u1") {
        const id = `task_${(count += 1)}`;
        pending.push(session.submit(run, { x: 0, y: 0 }, async () => { await sleep(random(5_000)); server.tasks.set(id, publicTask("processing", { id, quantity: 2 }) as PublicTask); return { ...server.tasks.get(id)! }; }, () => undefined).catch(() => undefined));
      } else if (action === 1) session.remove(pick);
      else if (action === 2 && pick.length) { clip = copyNodes(page(), pick); session.cut(pick); }
      else if (action === 3 && clip) { const fragment = clip; copied ||= fragment.nodes.some((node) => node.kind === "image"); session.store.edit((pages) => pasteNodes(pages, page().id, fragment, { x: 5, y: 5 }).pages); }
      else if (action === 4) session.undo();
      else if (action === 5) session.redo();
      else if (action === 6) session.store.openPage(session.store.get().pages[random(2)]?.id ?? "p1");
      else if (action === 7) { const running = [...server.tasks.values()].find((task) => task.status === "processing"); if (running) complete(server, running.id); }
      else if (action === 8) { server.user = ([null, "u1", "u2"] as const)[random(3)]; if (random(2)) session.checkAccount(server.user ?? undefined); }
      else if (action === 9) session.retrySave();
      else if (action === 10) { session.detach(); await advance(random(500)); session.attach({ refreshAccount: () => undefined, refreshImages: () => undefined }); }
      else session.store.edit((pages) => changePage(pages, page().id, (item) => addNodes(item, [note(`n${step}`)])));
      await advance(random(1_800));
    }
    server.user = "u1";
    server.after = () => undefined;
    server.before = () => undefined;
    session.checkAccount("u1");
    session.retrySave();
    await advance(10_000, 100);
    for (const id of server.tasks.keys()) complete(server, id);
    await advance(40_000, 100);
    await Promise.all(pending);
    const fail = (text: string) => problems.push(`seed ${seed}: ${text}`);
    if (session.get().save.state !== "saved") fail(`保存状态 ${session.get().save.state}`);
    if (JSON.stringify((server.row().snapshot as CanvasSnapshot).pages) !== JSON.stringify(session.store.get().pages)) fail("服务器和页面不一致");
    if (JSON.stringify(server.row("u2")) !== theirs) fail("动了别人的画布");
    if (server.mostSaves > 1) fail("同时有两个保存请求");
    const check = (when: string) => {
      if (spinning(session)) fail(`${when}在转圈`);
      const images = new Map<string, string[]>();
      for (const node of session.store.get().pages.flatMap((item) => item.nodes)) if (node.kind === "image" && node.taskId) images.set(node.taskId, [...(images.get(node.taskId) ?? []), node.imageId]);
      for (const [id, list] of images) if (new Set(list).size !== list.length && !copied) fail(`${when}${id} 同一张图放了两次：${list.join()}`);
    };
    check("最后");
    while (session.store.undo()) { if (spinning(session)) await advance(5_000); check("撤销时"); }
    while (session.store.redo()) { if (spinning(session)) await advance(5_000); check("重做时"); }
    session.close();
  }
  console.log([...new Set(problems.filter((text) => !text.includes("放了两次")))].slice(0, 20).join("\n"));
  console.log(`F4 有问题 ${new Set(problems.map((text) => text.split(":")[0])).size} / 250 轮；种类：${[...new Set(problems.map((text) => text.replace(/seed \d+: |task_\d+(_\d)?,?|，.*$/g, "")))].slice(0, 12).join(" | ")}`);
  expect(problems.slice(0, 8)).toEqual([]);
}, 100_000);
