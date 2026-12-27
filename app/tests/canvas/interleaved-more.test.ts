/** 几件事交错发生时的情形，续。来自逻辑复审的 r8，只改了接口名；另有改动的地方单独写明 */
import { describe, expect, jest, test } from "bun:test";
import { CanvasRequestError, loadCanvas, saveCanvasOnExit } from "../../components/canvas/canvas-api";
import type { CanvasToSave } from "../../components/canvas/canvas-api";
import type { CanvasPage, CanvasSnapshot } from "../../components/canvas/document";
import { addNodes, changePage, copyNodes, pasteNodes, placeNodes } from "../../components/canvas/operations";
import type { RunInput } from "../../components/canvas/operations";
import { CanvasSaver } from "../../components/canvas/saver";
import type { SaveStatus } from "../../components/canvas/saver";
import { openCanvas, startBlank } from "../../components/canvas/session";
import type { CanvasSession } from "../../components/canvas/session";
import type { PublicTask } from "../../lib/types";
import { imageNode, publicImage, publicTask, slotNode, snapshotOf, taskNode, waitingPage } from "../fixtures/canvas";
import { ApiError, advance, attachTo, hang, kinds, openTab, services, sleep, turn, createWorld } from "./world";

const world = createWorld();
const run: RunInput = { prompt: "一只猫", mode: "text_to_image", size: "auto", resolution: "auto", quality: "", quantity: 2, modelId: "m", modelName: "模型", referenceIds: [] };
const blank = (id = "p1", name = "第 1 页"): CanvasPage => ({ id, name, nodes: [], edges: [] });
const stored = (user = "u1") => world.server.row(user).snapshot as CanvasSnapshot;
const shown = (session: CanvasSession) => kinds(session.store.get());
const running = (id: string, userId = "u1"): PublicTask => publicTask("processing", { id, images: [], quantity: 2, userId });
const add = (id: string, userId = "u1") => { world.server.tasks.set(id, running(id, userId)); };
const finish = (id: string, extra: Partial<PublicTask> = {}) =>
  Object.assign(world.server.tasks.get(id)!, { status: "succeeded", progressStage: "completed", images: [1, 2].map((n) => publicImage(`${id}_${n}`, { taskId: id })), ...extra });
const put = (session: CanvasSession, id: string) => session.store.edit((pages) => changePage(pages, session.store.page().id, (page) => addNodes(page, [imageNode(id)])));
/** 余额不足，ms 毫秒后才答复 */
const poor = () => new ApiError("积分不足：本次需要 35", 402);
const later = async (session: CanvasSession, ms: number, problem: unknown) => session.submit(run, { x: 0, y: 0 }, async () => { await sleep(ms); throw problem; }, () => undefined).catch((caught: Error) => caught.message);
const placed = (snapshot: Pick<CanvasSnapshot, "pages">) => snapshot.pages.flatMap((page) => page.nodes.flatMap((node) => (node.kind === "image" && node.taskId ? [node.imageId] : [])));
const withUnknown = () => ({ pages: [{ ...blank(), nodes: [imageNode("a"), { id: "v", kind: "video", x: 0, y: 0, width: 10, height: 10 }] }], pageId: "p1", viewports: {} });

describe("三个停下来的原因：随机组合、随机顺序解除", () => {
  test("【P1】模型对照：任何一个原因还在就不发保存，状态是最要紧的那个；全部解除后存上最新内容", async () => {
    const problems: string[] = [];
    const reached = { pairs: 0, triples: 0, saves: 0, late: 0 };
    for (let seed = 1; seed <= 1_500; seed += 1) {
      jest.clearAllTimers();
      let value = seed * 7919 + 13;
      const random = (n: number) => { value = (value * 1103515245 + 12345) % 2147483648; return Math.floor((value / 2147483648) * n); };
      const server = { version: "v0", content: "{}", owner: "u1", login: "u1" as string | null, online: true };
      let count = 0;
      const model = { foreign: false, held: false, conflict: false };
      const history = new Set(["{}"]);
      /** 这一次发送开始读取服务器时，有没有停着：读取途中才停下的另外计数 */
      let asking = false;
      let content = "{}";
      let status: SaveStatus = { state: "saved" };
      let latest = "v0";
      const log: string[] = [];
      const answerable = async () => { await sleep(100 + random(900)); if (!server.online) throw new CanvasRequestError("断网", null); if (server.login === null) throw new CanvasRequestError("请先登录", 401); };
      const saver = new CanvasSaver("u1", "v0", {
        read: () => content,
        load: async () => { asking = true; await answerable(); return { ownerId: server.login!, version: server.login === "u1" ? server.version : "other", format: 1, updatedAt: null, snapshot: JSON.parse(server.login === "u1" ? server.content : '{"u2":1}') }; },
        save: async (canvas: CanvasToSave) => {
          reached.saves += 1;
          if (model.foreign || model.held || model.conflict) { if (asking) reached.late += 1; else problems.push(`seed ${seed}: 停着的时候发了保存（${JSON.stringify(model)}）${log.slice(-6).join(" ")}`); }
          asking = false;
          await answerable();
          if (server.login !== "u1") throw new CanvasRequestError("换了账号", 412);
          if (canvas.baseVersion !== server.version) throw new CanvasRequestError("别处存过", 409);
          server.version = `v${(count += 1)}`;
          server.content = canvas.content;
          history.add(canvas.content);
          return { ownerId: "u1", version: server.version, format: 1, updatedAt: null };
        },
        onStatus: (next) => { status = next; if (next.state === "otherAccount") model.foreign = true; if (next.state === "conflict") model.conflict = true; },
        onSaved: () => undefined,
        onConflict: (found) => { model.conflict = true; latest = found.version!; },
      });
      let edits = 0;
      const act = (action: number): void => {
        log.push(String(action));
        if (action <= 2) { content = `{"n":${(edits += 1)}}`; saver.changed(); }
        else if (action === 3) { server.login = "u2"; saver.block(); model.foreign = true; }
        else if (action === 4) { server.login = "u1"; model.foreign = false; saver.unblock(); }
        else if (action === 5) { model.held = true; saver.hold("看不懂"); }
        else if (action === 6) { model.held = false; saver.accept(); }
        else if (action === 7) { server.version = `v${(count += 1)}`; server.content = `{"elsewhere":${count}}`; history.add(server.content); }
        else if (action === 8 && status.state === "conflict") { model.conflict = false; saver.saveOver(server.version); }
        else if (action === 9 && status.state === "conflict") { model.conflict = false; content = server.content; saver.reset(server.version); }
        else if (action === 10) server.online = !server.online;
        else if (action === 11) server.login = server.login === null ? "u1" : server.login === "u1" ? null : server.login;
        else if (action === 12) saver.flush();
        const active = Number(model.foreign) + Number(model.held) + Number(model.conflict);
        if (active === 2) reached.pairs += 1;
        if (active === 3) reached.triples += 1;
        const expected = model.foreign ? "otherAccount" : model.held ? "held" : model.conflict ? "conflict" : null;
        if (expected && status.state !== expected) problems.push(`seed ${seed}: 应显示 ${expected}，显示 ${status.state}：${log.slice(-6).join(" ")}`);
      };
      for (let step = 0; step < 40; step += 1) { act(random(13)); await advance(random(2_500), 100); }
      server.online = true;
      server.login = "u1";
      for (const reason of random(2) ? ["held", "foreign"] : ["foreign", "held"]) { if (reason === "held") { model.held = false; saver.accept(); } else { model.foreign = false; saver.unblock(); } }
      saver.flush();
      await advance(70_000, 500);
      if ((status as SaveStatus).state === "conflict") { model.conflict = false; saver.saveOver(server.version); await advance(5_000, 200); }
      if (status.state !== "saved" || saver.unsaved || !history.has(content)) problems.push(`seed ${seed}: 最后 ${status.state} 未存 ${saver.unsaved} 服务器 ${server.content} 这里 ${content} ${log.join(" ")}`);
      saver.stop();
      void latest;
    }
    console.log(`P1 到过：两个同时 ${reached.pairs} 次，三个同时 ${reached.triples} 次，保存 ${reached.saves} 次；其中先问服务器、问的途中才停下、问完仍发出的 ${reached.late} 次`);
    expect(reached.triples).toBeGreaterThan(50);
    expect(problems.slice(0, 5)).toEqual([]);
  }, 100_000);
});

describe("已经知道换了账号", () => {
  test("【Q1】没有没存的内容时，切回标签页（自动重试）不应没核对就当作换回来了，否则又能点生成，扣到别人账上", async () => {
    const { server } = world;
    server.put(snapshotOf(blank()));
    const session = await openTab();
    server.user = "u2";
    session.checkAccount("u2");
    expect(session.refusal === null).toBe(false);
    session.retrySave(); // CanvasClient 的 onVisible：otherAccount 时每次回到标签页都调用
    await advance(10_000);
    let sent = 0;
    await session.submit(run, { x: 0, y: 0 }, async () => { sent += 1; return running("task_x", "u2"); }, () => undefined).catch(() => undefined);
    expect([session.get().save.state, sent]).toEqual(["otherAccount", 0]);
  });

  test("【Q2】有没存的内容时，切回标签页后、服务器答复之前也不应能点生成", async () => {
    const { server } = world;
    server.put(snapshotOf(blank()));
    const session = await openTab();
    put(session, "mine");
    server.user = "u2";
    session.checkAccount("u2");
    server.before = async () => { await sleep(3_000); }; // 网络慢
    session.retrySave();
    await advance(500);
    let sent = 0;
    void session.submit(run, { x: 0, y: 0 }, async () => { sent += 1; return running("task_x", "u2"); }, () => undefined).catch(() => undefined);
    await advance(10_000);
    expect(sent).toBe(0);
  });
});

describe("关页面、离开前要先问", () => {
  /** use-canvas-session.ts 的 keep()：每次会话状态变化时，按 stuck 挂上或去掉 beforeunload */
  const watch = (session: CanvasSession) => { const seen = { guarded: session.stuck }; session.subscribe(() => { seen.guarded = session.stuck; }); return seen; };

  test("【R1】打开时有看不懂的内容（不保存），之后的编辑关页面会丢：要先问", async () => {
    world.server.put(withUnknown());
    const session = await openTab();
    await advance(1_000);
    const seen = watch(session);
    put(session, "mine");
    await advance(5_000);
    expect([session.get().save.state, session.unsaved, session.stuck, seen.guarded]).toEqual(["held", true, true, true]);
  });

  test("【R2】换了账号以后才编辑的，同样要先问", async () => {
    world.server.put(snapshotOf(blank()));
    const session = await openTab();
    const seen = watch(session);
    session.checkAccount("u2");
    put(session, "mine");
    await advance(5_000);
    expect([session.get().save.state, session.stuck, seen.guarded]).toEqual(["otherAccount", true, true]);
  });

  test("【R3】断网时一次次重试，正在重试的那几十秒里关页面也要先问", async () => {
    const { server } = world;
    server.put(snapshotOf(blank()));
    const session = await openTab();
    server.before = () => hang(); // 请求发出去没有回音，等到超时
    put(session, "mine");
    await advance(50_000, 200);
    let asked = 0;
    for (let second = 0; second < 300; second += 1) { await advance(1_000, 250); asked += session.stuck ? 1 : 0; }
    expect(asked).toBeGreaterThan(290);
  });
});

describe("提交超时以后答复才到", () => {
  test("【S1】不重复放图、不重复提示、不改已经标好的状态；再点停止、剪贴、撤销也不乱", async () => {
    const { server } = world;
    server.put(snapshotOf(blank()));
    const session = await openTab();
    const notices: string[] = [];
    session.subscribe(() => { const text = `${session.get().notice?.text ?? ""}|${session.get().flash}`; if (notices.at(-1) !== text) notices.push(text); });
    const submitted = session.submit(run, { x: 0, y: 0 }, async () => { add("task_1"); await sleep(90_000); return running("task_1"); }, () => undefined).catch((caught: Error) => caught.message);
    await advance(61_000, 500);
    expect(await submitted).toContain("可能已经提交并扣费");
    const before = [JSON.stringify(session.store.get().pages), notices.length, session.get().tasks.length];
    finish("task_1");
    await advance(60_000, 500);
    expect([JSON.stringify(session.store.get().pages), notices.length, session.get().tasks.length]).toEqual(before);
    while (session.store.undo()) await turn();
    while (session.store.redo()) await turn();
    await advance(5_000);
    expect([shown(session), session.unfinished, server.polls().length]).toEqual([["task:failed", "slot:failed", "slot:failed"], false, 0]);
  });

  test("【S2】超时以后迟到的失败：没有未处理的错误", async () => {
    world.server.put(snapshotOf(blank()));
    const session = await openTab();
    const loose: unknown[] = [];
    const note = (reason: unknown) => { loose.push(reason); };
    process.on("unhandledRejection", note);
    void session.submit(run, { x: 0, y: 0 }, async () => { await sleep(90_000); throw new ApiError("积分不足", 402); }, () => undefined).catch(() => undefined);
    await advance(120_000, 500);
    jest.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 20));
    process.off("unhandledRejection", note);
    jest.useFakeTimers();
    expect(loose).toEqual([]);
  });

  test("【S3】超时前剪切着、超时后才粘贴：标成可能已扣费，不转圈", async () => {
    world.server.put(snapshotOf(blank()));
    const session = await openTab();
    void session.submit(run, { x: 0, y: 0 }, () => hang(), () => undefined).catch(() => undefined);
    await advance(1_000);
    const ids = session.store.page().nodes.map((node) => node.id);
    const cut = copyNodes(session.store.page(), ids);
    session.cut(ids);
    await advance(61_000, 500);
    session.store.edit((pages) => pasteNodes(pages, "p1", cut, { x: 0, y: 0 }).pages);
    await advance(1_000);
    expect([shown(session), (session.store.page().nodes[0] as { unsure?: boolean }).unsure]).toEqual([["task:failed", "slot:failed", "slot:failed"], true]);
  });

  test("【S4】超时和“两份都留”、答复前点停止交错", async () => {
    const { server } = world;
    server.put(snapshotOf(blank()));
    const session = await openTab();
    const own = session.submit(run, { x: 0, y: 0 }, async () => { await sleep(80_000); return running("task_1"); }, () => undefined).catch(() => undefined);
    await advance(2_000);
    server.put(snapshotOf({ ...blank(), nodes: [imageNode("u")] }));
    put(session, "mine");
    await advance(3_000);
    expect(session.get().save.state).toBe("conflict");
    await session.resolveConflict("both");
    session.remove(session.store.page().nodes.map((node) => node.id));
    await session.stopTask(session.get().notice!.stopTaskId!);
    await advance(120_000, 500);
    await own;
    expect([session.get().save.state, session.get().notice?.text.includes("没法停止"), session.unfinished, server.calls.some((call) => call.url.endsWith("/cancel"))]).toEqual(["saved", true, false, false]);
  });
});

describe("换账号发生在提交的各个阶段", () => {
  const phases: Array<{ name: string; switchAt: number; backAt: number; charged: "u1" | "u2" }> = [
    { name: "服务器收到之前", switchAt: 100, backAt: 8_000, charged: "u2" },
    { name: "已经记在原账号上，答复还在路上", switchAt: 1_500, backAt: 8_000, charged: "u1" },
    { name: "答复刚回来", switchAt: 3_100, backAt: 8_000, charged: "u1" },
    { name: "答复回来之前就换回来了", switchAt: 1_500, backAt: 2_200, charged: "u1" },
  ];
  for (const knows of [true, false]) {
    for (const { backAt, charged, name, switchAt } of phases) {
      test(`【T1】${name}（页面${knows ? "马上知道" : "靠请求才知道"}）`, async () => {
        const { server } = world;
        server.put(snapshotOf(blank()));
        server.put(snapshotOf(blank("p1", "乙的")), 1, "u2");
        const theirs = JSON.stringify(server.row("u2"));
        const session = await openTab();
        server.before = (call) => (call.url.startsWith("/api/generation-tasks/") && server.user !== charged ? new Response(JSON.stringify({ error: "无权访问该任务" }), { status: 403 }) : undefined);
        let owner = "";
        const submitted = session.submit(run, { x: 0, y: 0 }, async () => { await sleep(1_000); owner = server.user!; add("task_1", owner); await sleep(2_000); return running("task_1", owner); }, () => undefined).catch((caught: Error) => caught.message);
        for (let at = 0; at < 12_000; at += 100) {
          if (at === switchAt) { server.user = "u2"; if (knows) session.checkAccount("u2"); }
          if (at === backAt) { server.user = "u1"; if (knows) session.checkAccount("u1"); else session.retrySave(); }
          await advance(100, 50);
        }
        finish("task_1");
        await advance(20_000, 200);
        const message = await submitted;
        expect([owner, JSON.stringify(server.row("u2")) === theirs, session.get().save.state]).toEqual([charged, true, "saved"]);
        if (charged === "u1") expect([message, placed(stored()).sort()]).toEqual([undefined, ["task_1_1", "task_1_2"]]);
        else expect([String(message).includes("账号已经换了"), kinds(stored())]).toEqual([true, ["task:failed", "slot:failed", "slot:failed"]]);
      });
    }
  }
});

describe("先问服务器、问的途中停下", () => {
  test("【X1】登录过期后重试，先问的那次还没回来画布就出错了：问完不应再把内容发出去", async () => {
    const { server } = world;
    server.put(snapshotOf(blank()));
    const session = await openTab();
    server.user = null;
    put(session, "mine");
    await advance(2_000);
    server.user = "u1";
    server.before = async (call) => { if (call.method === "GET") await sleep(1_000); };
    const saves = server.saves().length;
    session.retrySave();
    await advance(300);
    session.crash();
    await advance(10_000);
    expect(server.saves().length - saves).toBe(0);
  });
});

describe("放弃旧内容与另一标签页的先后", () => {
  const tldraw = { document: { store: {} } };
  const start = async () => { const opened = openCanvas(await loadCanvas(), services()); const session = startBlank(opened, services()); attachTo(session); return session; };

  test("【U1】两边都停在“打不开”：先后放弃、先后编辑，谁先存谁的在，另一边都会被问", async () => {
    for (const order of ["甲先放弃先编辑", "乙先编辑", "乙放弃存好后甲才放弃", "同时编辑"] as const) {
      const { server } = world;
      server.put(tldraw, null);
      const openedA = openCanvas(await loadCanvas(), services());
      const openedB = openCanvas(await loadCanvas(), services());
      const blankOf = (opened: typeof openedA) => { const session = startBlank(opened, services()); attachTo(session); return session; };
      let a: CanvasSession; let b: CanvasSession;
      if (order === "乙放弃存好后甲才放弃") { b = blankOf(openedB); put(b, "b"); await advance(3_000); a = blankOf(openedA); put(a, "a"); }
      else { a = blankOf(openedA); b = blankOf(openedB); if (order === "甲先放弃先编辑") { put(a, "a"); await advance(3_000); put(b, "b"); } else if (order === "乙先编辑") { put(b, "b"); await advance(3_000); put(a, "a"); } else { put(a, "a"); put(b, "b"); } }
      await advance(5_000);
      const states = [a.get().save.state, b.get().save.state].sort();
      expect([order, states]).toEqual([order, ["conflict", "saved"]]);
      const loser = a.get().save.state === "conflict" ? a : b;
      await loser.resolveConflict("both");
      await advance(3_000);
      expect([order, stored().pages.flatMap((page) => page.nodes.map((node) => node.id)).sort()]).toEqual([order, ["a", "b"]]);
      a.close(); b.close();
    }
  });

  test("【U2】画布出错时有一次保存在途：存进去了但不知道，重新开始后不无声盖掉它", async () => {
    const { server } = world;
    server.put(snapshotOf(blank()));
    const session = await openTab();
    server.after = (call) => (call.method === "PUT" ? "drop" : undefined);
    put(session, "work");
    await advance(950);
    session.crash();
    await advance(2_000);
    server.after = () => undefined;
    const next = startBlank({ session }, services());
    attachTo(next);
    put(next, "new");
    await advance(5_000);
    expect([next.get().save.state, stored().pages[0].nodes[0].id]).toEqual(["conflict", "work"]);
  });

  test("【U3】什么都没改就离开：旧内容原样留着", async () => {
    world.server.put(tldraw, null);
    const session = await start();
    session.detach();
    await advance(60_000);
    expect([world.server.row().format, session.unfinished]).toEqual([null, false]);
  });
});

describe("放第几张", () => {
  test("【V1】删掉第一个位置、只生成了一张：留着的位置正等着，这张图应当放进去", async () => {
    const { server } = world;
    add("task_1");
    server.put(snapshotOf(waitingPage()));
    const session = await openTab();
    session.remove(["s1"]);
    finish("task_1", { images: [publicImage("task_1_1")], errorMessage: "只生成了 1 / 2 张，未生成的部分不收费。" });
    await advance(5_000);
    expect(placed(session.store.get())).toEqual(["task_1_1"]);
  });

  test("【V2】没有 place 的旧内容：提示有节点看不懂、确认前不保存、原内容不动", async () => {
    const { server } = world;
    add("task_1");
    const old = JSON.parse(JSON.stringify(snapshotOf(waitingPage()))) as CanvasSnapshot;
    for (const node of old.pages[0].nodes) delete (node as { place?: number }).place;
    server.put(old);
    const session = await openTab();
    expect([session.get().save.state, session.get().notice?.text]).toEqual(["held", "画布里有 2 个节点看不懂，没有显示出来。"]);
    finish("task_1");
    await advance(5_000);
    put(session, "mine");
    await advance(60_000, 200);
    expect(JSON.stringify(stored().pages)).toBe(JSON.stringify(old.pages)); // 原内容一个字没动
    // 原来的测试在这里要求图仍能放上来。看不懂的位置不显示，图也就没有地方放，要说明在哪里能找到
    expect([placed(session.store.get()).length, session.get().notice?.text.includes("历史素材")]).toEqual([0, true]);
  });

  test("【V3】四张图、打乱剪贴到几页、部分已删：每个位置一张，不重复", async () => {
    for (let seed = 0; seed < 40; seed += 1) {
      const { server } = world;
      server.tasks.set("task_4", publicTask("processing", { id: "task_4", quantity: 4, images: [] }));
      const nodes = [taskNode("t", { taskId: "task_4", quantity: 4, outputCount: 4 }), ...[0, 1, 2, 3].map((place) => slotNode(`q${place}`, { taskId: "task_4", place }))];
      server.put(snapshotOf({ ...blank(), nodes }, blank("p2"), blank("p3")));
      const session = await openTab();
      const order = [0, 1, 2, 3].map((place) => ({ place, key: (seed * (place + 3) * 7) % 11 })).sort((a, b) => a.key - b.key).map((item) => item.place);
      for (const [index, place] of order.entries()) {
        const from = session.store.get().pages.find((page) => page.nodes.some((node) => node.id === `q${place}`))!;
        session.store.openPage(from.id);
        const cut = copyNodes(from, [`q${place}`]);
        session.cut([`q${place}`]);
        const target = ["p1", "p2", "p3"][(seed + index) % 3];
        if ((seed + index) % 5 !== 0) session.store.edit((pages) => pasteNodes(pages, target, cut, { x: 1, y: 1 }).pages);
        if (index === 1) { Object.assign(server.tasks.get("task_4")!, { status: "succeeded", images: [0, 1, 2, 3].map((n) => publicImage(`g${n}`, { taskId: "task_4" })) }); await advance(2_000); }
      }
      await advance(6_000);
      const all = placed(session.store.get());
      expect([seed, new Set(all).size, all.length]).toEqual([seed, all.length, order.filter((_, index) => (seed + index) % 5 !== 0).length]);
      session.close();
    }
  });
});

describe("查任务时正好换回来", () => {
  test("【Z1】用别人的身份查任务被拒，紧接着就换回了原来的账号：不能把还在的任务标成失败", async () => {
    const { server } = world;
    add("task_1");
    server.put(snapshotOf(waitingPage()));
    const session = await openTab();
    await advance(300);
    server.user = "u2";
    server.before = (call) => (call.url.includes("task_1") && server.user === "u2" ? new Response(JSON.stringify({ error: "无权访问该任务" }), { status: 403 }) : undefined);
    server.after = (call) => { if (call.url.includes("task_1") && call.status === 403) server.user = "u1"; }; // 被拒之后、问画布是谁的之前，换回来了
    await advance(3_000);
    server.user = "u1";
    finish("task_1");
    await advance(10_000);
    expect(shown(session)).toEqual(["task:succeeded", "image", "image"]);
  });
});

describe("“两份都留”以后，两页里有编号相同的节点", () => {
  test("【Y1】提交没答复时冲突、选“两份都留”，再在副本里剪切一个等图的位置粘贴：应当接着等图", async () => {
    const { server } = world;
    server.put(snapshotOf(blank()));
    const session = await openTab();
    const submitted = session.submit(run, { x: 0, y: 0 }, async () => { await sleep(6_000); add("task_1"); return running("task_1"); }, () => undefined);
    await advance(2_000); // 带提交编号的节点已经存下
    // 另一个标签页打开了这一份（它不认得这个提交，标成失败）并存过
    server.put({ ...stored(), pages: stored().pages.map((page) => ({ ...page, nodes: page.nodes.map((node) => (node.kind === "task" || node.kind === "slot" ? { ...node, taskId: "", status: "failed" as const } : node)) })) });
    put(session, "mine");
    await advance(2_000);
    expect(session.get().save.state).toBe("conflict");
    await session.resolveConflict("both");
    await advance(4_000);
    await submitted;
    const slot = session.store.page().nodes.find((node) => node.kind === "slot" && node.status === "loading")!;
    const cut = copyNodes(session.store.page(), [slot.id]);
    session.cut([slot.id]);
    expect(session.get().notice?.text).toContain("粘贴后会接着等图");
    session.store.edit((pages) => pasteNodes(pages, session.store.page().id, cut, { x: 0, y: 0 }).pages);
    finish("task_1");
    await advance(5_000);
    expect(placed(session.store.get()).sort()).toEqual(["task_1_1", "task_1_2"]);
  });
});

describe("登录过期", () => {
  test("【W1】过期期间别处存过、又换成别人、再换回来：先问后存，不把别人的当自己的", async () => {
    const { server } = world;
    server.put(snapshotOf(blank()));
    server.put(snapshotOf({ ...blank("p1", "乙的"), nodes: [imageNode("z")] }), 1, "u2");
    const session = await openTab();
    server.user = null;
    put(session, "mine");
    await advance(3_000);
    server.user = "u2";
    await advance(70_000, 500);
    expect(session.get().save.state).toBe("otherAccount");
    server.user = "u1";
    server.put(snapshotOf({ ...blank(), nodes: [imageNode("theirs")] }));
    session.retrySave();
    await advance(3_000);
    expect([session.get().save.state, stored().pages[0].nodes[0].id, stored("u2").pages[0].nodes[0].id]).toEqual(["conflict", "theirs", "z"]);
  });

  test("【W2】过期时关页面发过最后一份、页面没真的关：回来后不和自己冲突", async () => {
    const { server } = world;
    server.put(snapshotOf(blank()));
    const session = await openTab();
    server.user = null;
    put(session, "a");
    await advance(3_000);
    server.user = "u1"; // 在另一个标签页登录了
    const left = session.leftover();
    if (left) saveCanvasOnExit(left);
    await advance(200);
    put(session, "b");
    session.retrySave();
    await advance(5_000);
    expect([session.get().save.state, stored().pages[0].nodes.length]).toEqual(["saved", 2]);
  });
});

describe("收回和重查，来自逻辑复审的 r10，没有改动", () => {
  test("【A2】答复之前撤销了这次生成：不应留下一步什么都不变的重做", async () => {
    world.server.put(snapshotOf(blank()));
    const session = await openTab();
    const done = later(session, 1_000, poor());
    session.undo();
    await advance(2_000);
    await done;
    expect([shown(session), session.store.get().canUndo, session.store.get().canRedo]).toEqual([[], false, false]);
  });

  test("【A3】答复之前挪过刚放上的节点：不应留下一步什么都不变的撤销", async () => {
    world.server.put(snapshotOf(blank()));
    const session = await openTab();
    const done = later(session, 1_000, poor());
    session.store.edit((pages) => changePage(pages, "p1", (page) => placeNodes(page, new Map(page.nodes.map((node) => [node.id, { x: node.x + 9 }])))));
    await advance(2_000);
    await done;
    expect([shown(session), session.store.get().canUndo]).toEqual([[], false]);
  });

  test("【A4】撤销、重做走遍：任何一步都没有这次提交的残留，用户自己的每一步都在", async () => {
    world.server.put(snapshotOf(blank()));
    const session = await openTab();
    for (const id of ["a", "b"]) put(session, id);
    const done = later(session, 1_000, poor());
    put(session, "c");
    session.undo();
    session.redo();
    put(session, "d");
    await advance(2_000);
    await done;
    const steps: string[] = [];
    while (session.store.undo()) steps.push(session.store.page().nodes.map((node) => node.id).join(""));
    while (session.store.redo()) steps.push(session.store.page().nodes.map((node) => node.id).join(""));
    expect(steps).toEqual(["abc", "ab", "a", "", "a", "ab", "abc", "abcd"]);
  });

  test("【A6】收回后内容和上次存的一样：不应再存一遍，换出一个新版本让另一个标签页白白冲突", async () => {
    world.server.put(snapshotOf(blank()));
    const [first, second] = [await openTab(), await openTab()];
    const waiting = later(first, 0, poor());
    await advance(3_000);
    await waiting;
    put(second, "mine");
    await advance(3_000);
    expect([second.get().save.state, world.server.saves().length]).toEqual(["saved", 1]);
  });

  test("【C2】查询正在路上时点重试、切回标签页：同一个任务不应同时有两条查询", async () => {
    const { server } = world;
    server.tasks.set("task_1", publicTask("processing", { id: "task_1", quantity: 2 }));
    server.put(snapshotOf(waitingPage()));
    let flying = 0;
    let most = 0;
    const session = await openTab();
    server.before = async (call) => { if (!call.url.includes("task_1")) return undefined; flying += 1; most = Math.max(most, flying); await sleep(5_000); flying -= 1; return "drop"; };
    await advance(9_000, 100); // 第一次 5 秒后失败，等 2.8 秒自动重查，这时第二次正在路上
    session.retrySave();
    await advance(2_000, 100);
    expect(most).toBe(1);
  });

  test("【C3】只生成了一张、第一个位置剪切着：图放进留下的位置后再粘贴，不应再放一张一样的", async () => {
    const { server } = world;
    server.tasks.set("task_1", publicTask("processing", { id: "task_1", quantity: 2 }));
    server.put(snapshotOf(waitingPage()));
    const session = await openTab();
    const cut = copyNodes(session.store.page(), ["s1"]);
    session.cut(["s1"]);
    server.tasks.set("task_1", publicTask("succeeded", { id: "task_1", quantity: 2, images: [publicImage("g1")], errorMessage: "只生成了 1 / 2 张。" }));
    await advance(3_000);
    session.store.edit((pages) => pasteNodes(pages, "p1", cut, { x: 0, y: 0 }).pages);
    await advance(5_000);
    expect(session.store.page().nodes.flatMap((node) => (node.kind === "image" ? [node.imageId] : []))).toEqual(["g1"]);
  });
});
