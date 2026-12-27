/** 随机交错：提交、换账号、超时、冲突、剪切换页、出错重开。来自逻辑复审的 r9，只改了接口名 */
import { expect, jest, test } from "bun:test";
import { saveCanvas } from "../../components/canvas/canvas-api";
import { isSubmissionId } from "../../components/canvas/document";
import type { CanvasNode, CanvasPage, CanvasSnapshot } from "../../components/canvas/document";
import { addNodes, changePage, copyNodes, pasteNodes } from "../../components/canvas/operations";
import type { RunInput } from "../../components/canvas/operations";
import { startBlank } from "../../components/canvas/session";
import type { CanvasSession } from "../../components/canvas/session";
import type { PublicTask } from "../../lib/types";
import { publicImage, publicTask, snapshotOf } from "../fixtures/canvas";
import { FakeServer, advance, attachTo, kinds, openTab, services, sleep, createWorld } from "./world";

const world = createWorld();
const blank = (id: string): CanvasPage => ({ id, name: id, nodes: [], edges: [] });
const maker = (seed: number) => { let value = seed * 7919 + 13; return (n: number) => { value = (value * 1103515245 + 12345) % 2147483648; return Math.floor((value / 2147483648) * n); }; };
const note = (id: string): CanvasNode => ({ id, kind: "note", x: 0, y: 0, width: 10, height: 10, text: id });
const run = (quantity: 1 | 2 | 4): RunInput => ({ prompt: "一只猫", mode: "text_to_image", size: "auto", resolution: "auto", quality: "", quantity, modelId: "m", modelName: "模型", referenceIds: [] });

/**
 * 两个标签页都是甲的。提交要 0–8 秒才有答复，偶尔 90 秒（会超时）；随时可能换成乙登录、登录过期、断网；
 * 剪切后马上粘到别的页；离开再回来；冲突只选“两份都留”；偶尔画布出错、放弃后从空白开始（那一页的东西不再算）
 */
test("【F6】提交、换账号、超时、冲突、剪切换页、出错重开交错在一起", async () => {
  const problems: string[] = [];
  const seen = { conflicts: 0, switches: 0, timeouts: 0, crashes: 0, refused: 0 };
  for (let seed = 1; seed <= 400; seed += 1) {
    jest.clearAllTimers();
    const random = maker(seed + 9_000);
    const server = (world.server = new FakeServer());
    server.put(snapshotOf(blank("p1"), blank("p2")));
    server.put(snapshotOf(blank("乙")), 1, "u2");
    const theirs = JSON.stringify(server.row("u2"));
    const flying = [0, 0];
    let most = 0;
    let online = true;
    const extra = (index: number) => ({ save: async (canvas: Parameters<typeof saveCanvas>[0]) => { flying[index] += 1; most = Math.max(most, flying[index]); try { return await saveCanvas(canvas); } finally { flying[index] -= 1; } } });
    const tabs: CanvasSession[] = [await openTab(extra(0)), await openTab(extra(1))];
    server.before = async (call) => {
      await sleep(random(500));
      const id = /generation-tasks\/([^/]+)/.exec(call.url)?.[1];
      if (server.user && id && server.tasks.get(id)?.userId !== server.user) return new Response(JSON.stringify({ error: "无权访问该任务" }), { status: 403 });
      return online ? undefined : "drop";
    };
    const mine: Array<Set<string>> = [new Set(), new Set()];
    const own: Array<Map<string, number>> = [new Map(), new Map()];
    const pending: Array<Promise<unknown>> = [];
    let count = 0;
    let dropped = 0;
    /** 原页和副本里有同一个位置时，用户把一个粘到另一个所在的页：这页就该有两张一样的。只有这种重复不算错（原来的测试把它也算作错） */
    const doubled = new Set<string>();
    const say = (text: string) => problems.push(`seed ${seed}: ${text}`);
    const settle = async () => { for (const tab of tabs) if (tab.get().save.state === "conflict") { seen.conflicts += 1; const choosing = tab.resolveConflict("both"); await advance(3_000); await choosing; } };
    const back = () => { server.user = "u1"; for (const tab of tabs) { tab.checkAccount("u1"); tab.retrySave(); } };
    const complete = (id: string) => { const task = server.tasks.get(id)!; if (task.status === "processing") Object.assign(task, { status: "succeeded", images: Array.from({ length: task.quantity }, (_, n) => publicImage(`${id}_${n}`, { taskId: id })) }); };
    for (let step = 0; step < 30; step += 1) {
      const index = random(2);
      const tab = tabs[index];
      const action = random(14);
      if (action <= 1) { const id = `note_${index}_${step}`; mine[index].add(id); tab.store.edit((pages) => changePage(pages, tab.store.page().id, (page) => addNodes(page, [note(id)]))); }
      else if (action <= 4 && count < 5) {
        const number = (count += 1);
        const id = `task_${number}`;
        const quantity = ([1, 2, 4] as const)[random(3)];
        const known = tab.get().save.state === "otherAccount";
        const slow = random(8) === 0;
        let sent = false;
        pending.push(tab.submit(run(quantity), { x: 0, y: 0 }, async () => {
          sent = true;
          if (known) say("明知换了账号仍提交了");
          await sleep(random(1_500));
          if (server.user === null) throw new Error("没有登录");
          const owner = server.user;
          server.tasks.set(id, publicTask("processing", { id, quantity, userId: owner, images: [] }) as PublicTask);
          await sleep(slow ? 90_000 : random(6_500));
          return { ...server.tasks.get(id)! };
        }, () => undefined).then(() => { if (number > dropped) own[index].set(id, quantity); }, (caught: Error) => { if (!sent) seen.refused += 1; else if (slow && caught.message.includes("可能已经")) seen.timeouts += 1; }));
      } else if (action === 5) { const running = [...server.tasks.values()].filter((task) => task.status === "processing"); if (running.length) complete(running[random(running.length)].id); }
      else if (action === 6) { const page = tab.store.page(); const chosen = page.nodes.filter((node) => node.kind === "slot" && node.status === "loading" && random(2)).map((node) => node.id); if (chosen.length) { const cut = copyNodes(page, chosen); tab.cut(chosen); if (random(2)) await advance(random(4_000)); const pages = tab.store.get().pages; const target = pages[random(pages.length)];
        for (const node of cut.nodes) {
          if (node.kind !== "slot") continue;
          const image = `${node.taskId}_${node.place}`;
          if (target.nodes.some((item) => (item.kind === "slot" && item.taskId === node.taskId && item.place === node.place) || (item.kind === "image" && item.imageId === image))) doubled.add(isSubmissionId(node.taskId) ? `${node.taskId}#${node.place}` : image);
        }
        tab.store.edit((current) => pasteNodes(current, target.id, cut, { x: 1, y: 1 }).pages); } }
      else if (action === 7) { seen.switches += 1; server.user = random(3) ? "u2" : null; if (random(2)) tabs.forEach((item) => item.checkAccount(server.user ?? undefined)); }
      else if (action === 8) back();
      else if (action === 9) online = !online;
      else if (action === 10) { tab.detach(); await advance(random(2_000)); attachTo(tab); }
      else if (action === 11) tab.store.openPage(tab.store.get().pages[random(tab.store.get().pages.length)].id);
      else if (action === 12 && random(5) === 0) { seen.crashes += 1; tab.crash(); tabs[index] = startBlank({ session: tab }, services(extra(index))); attachTo(tabs[index]); /* 放弃的是整张画布：两边以前存下的都不再算 */ mine.forEach((set) => set.clear()); own.forEach((map) => map.clear()); dropped = count; }
      await advance(random(3_000), 100);
      if (random(3) === 0) await settle();
    }
    online = true;
    back();
    for (let round = 0; round < 12; round += 1) { await advance(9_000, 200); back(); await settle(); for (const id of server.tasks.keys()) complete(id); }
    await Promise.all(pending);
    await advance(30_000, 200);
    await settle();
    await advance(10_000, 200);
    if (JSON.stringify(server.row("u2")) !== theirs) say("动了乙的画布");
    if (most > 1) say("一个标签页同时有两个保存请求");
    const saved = server.row().snapshot as CanvasSnapshot;
    const present = new Set(saved.pages.flatMap((page) => page.nodes.map((node) => node.id)));
    for (const page of saved.pages) { const images = page.nodes.flatMap((node) => (node.kind === "image" ? [node.imageId] : [])); if (images.some((image, at) => images.indexOf(image) !== at && !doubled.has(image))) say(`${page.name} 同一张图放了两次`); }
    for (const [index, tab] of tabs.entries()) {
      const { state } = tab.get().save;
      if (state === "conflict") continue;
      if (state !== "saved") { say(`标签页 ${index} 最后 ${state}`); continue; }
      for (const id of mine[index]) if (!present.has(id)) say(`标签页 ${index} 的便签不见了`);
      const crashed = seen.crashes > 0 && own[index].size === 0;
      for (const [id, quantity] of own[index]) {
        if (crashed || server.tasks.get(id)!.userId !== "u1") continue;
        const images = new Set(saved.pages.flatMap((page) => page.nodes.flatMap((node) => (node.kind === "image" && node.taskId === id ? [node.imageId] : [])))).size;
        if (images !== quantity) say(`标签页 ${index} 发起的 ${id} 应有 ${quantity} 张，有 ${images} 张`);
      }
      if (kinds(tab.store.get()).some((kind) => kind === "task:running" || kind === "slot:loading")) say(`标签页 ${index} 还在转圈`);
      if (tab.unfinished) say(`标签页 ${index} 还没做完`);
    }
    tabs.forEach((tab) => tab.close());
  }
  console.log(`F6 ${JSON.stringify(seen)} 有问题 ${new Set(problems.map((text) => text.split(":")[0])).size} / 400 轮`);
  console.log([...new Set(problems.map((text) => text.replace(/seed \d+: |标签页 \d |task_\d+ /g, "")))].slice(0, 12).join(" | "));
  expect(problems.slice(0, 10)).toEqual([]);
}, 150_000);
