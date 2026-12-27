import { describe, expect, test } from "bun:test";
import { CanvasRequestError, cancelTask, createTask, fetchTask, loadCanvas, saveCanvas, saveCanvasOnExit, saveTimeoutFor, uploadImage, uploadTimeoutFor } from "../../components/canvas/canvas-api";
import type { CanvasSnapshot } from "../../components/canvas/document";
import { addNodes, changePage, placeNodes } from "../../components/canvas/operations";
import { CanvasSaver } from "../../components/canvas/saver";
import type { CanvasSession } from "../../components/canvas/session";
import { elapsedSince } from "../../components/server-clock";
import { imageNode, publicImage, publicTask, snapshotOf, waitingPage } from "../fixtures/canvas";
import { advance, hang, openTab, sleep, turn, createWorld } from "./world";

const world = createWorld();
const start = () => snapshotOf({ id: "p1", name: "第 1 页", nodes: [imageNode("a")], edges: [] });
const move = (session: CanvasSession, x: number) => session.store.edit((pages) => changePage(pages, "p1", (page) => placeNodes(page, new Map([["a", { x }]]))));
const storedX = () => (world.server.row().snapshot as CanvasSnapshot).pages[0].nodes[0].x;
const badGateway = () => new Response("<html>502</html>", { status: 502 });

describe("保存的时机", () => {
  test("默认参数：停手 0.9 秒后存一次；拖动 30 秒期间一次也不存", async () => {
    world.server.put(start());
    const session = await openTab();
    for (let index = 1; index <= 300; index += 1) { move(session, index); await advance(100); }
    expect(world.server.saves().length).toBe(0);
    await advance(850);
    expect(world.server.saves().length).toBeLessThanOrEqual(1);
    await advance(200);
    expect([world.server.saves().length, storedX(), session.get().save.state]).toEqual([1, 300, "saved"]);
  });

  test("服务器恢复后，用户一直在正常编辑（每 5 秒一次）也应当存得上", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    server.before = (call) => (call.method === "PUT" ? badGateway() : undefined);
    move(session, 1);
    await advance(40_000); // 连续失败，间隔到了 10 秒
    server.before = () => undefined; // 恢复正常
    const failed = server.saves().length;
    for (let index = 2; index <= 60; index += 1) { move(session, index); await advance(5_000); } // 5 分钟
    expect(server.saves().length - failed).toBeGreaterThan(0);
    expect(session.get().save.state).toBe("saved");
  });

  test("请求卡死：45 秒超时后读一次、重发，之后的改动照常保存", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    let first = true;
    server.before = (call) => { if (call.method === "PUT" && first) { first = false; return hang(); } return undefined; };
    move(session, 1);
    await advance(3_000);
    move(session, 2);
    await advance(60_000);
    expect([storedX(), session.get().save.state, server.mostSaves]).toEqual([2, "saved", 1]);
  });

  test("存进去了但答复丢了，期间又改过：认作自己存的，接着存新的", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    let first = true;
    server.after = (call) => { if (call.method === "PUT" && first) { first = false; return "drop"; } return undefined; };
    move(session, 1);
    await advance(1_000);
    move(session, 2);
    await advance(10_000);
    expect([storedX(), session.get().save.state]).toEqual([2, "saved"]);
  });

  test("登录过期：一直保留内容，不通知外壳（它会跳走），只问登录回来没有，重新登录后存上", async () => {
    const { server } = world;
    server.put(start());
    let told = 0;
    const session = await openTab({ refreshAccount: () => { told += 1; } });
    server.user = null;
    move(session, 1);
    await advance(30_000);
    expect([told, session.unsaved, session.get().save.state]).toEqual([0, true, "signedOut"]);
    expect(server.saves().length).toBe(1); // 整份内容只传过一次，之后都是很小的读取请求
    const asked = server.calls.length;
    await advance(600_000, 200);
    expect(server.calls.length - asked).toBeLessThan(12);
    server.user = "u1";
    await advance(61_000); // 最长每分钟问一次
    expect([storedX(), session.get().save.state, server.saves().length]).toEqual([1, "saved", 2]);
  });

  test("登录过期后回到标签页或点了按钮：马上接着存；这期间别处存过就算冲突", async () => {
    for (const elsewhere of [false, true]) {
      const { server } = world;
      server.put(start());
      const session = await openTab();
      server.user = null;
      move(session, 1);
      await advance(120_000, 200);
      server.user = "u1";
      if (elsewhere) {
        server.put(start());
      }
      session.retrySave();
      await advance(200);
      expect([storedX(), session.get().save.state]).toEqual(elsewhere ? [0, "conflict"] : [1, "saved"]);
      session.close();
    }
  });
});

describe("保存里的状态", () => {
  test("状态通知的接收方抛错一次，不应让以后所有改动都存不上", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    let thrown = false;
    session.subscribe(() => { if (!thrown && session.get().save.state === "saving") { thrown = true; throw new Error("界面里的错误"); } });
    const { error } = console;
    console.error = () => undefined; // 出错会记到控制台，这里是故意的
    move(session, 1);
    await advance(2_000);
    move(session, 2);
    session.retrySave();
    await advance(120_000);
    console.error = error;
    expect(storedX()).toBe(2);
  });

  test("关闭页面时存了最后一份、但页面其实没关（取消离开或从后退缓存回来）：再改不应和自己冲突", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    move(session, 1);
    const left = session.leftover();
    expect(left === null).toBe(false);
    await saveCanvas(left!); // 与 saveCanvasOnExit 发出的请求相同
    move(session, 2);
    await advance(5_000);
    expect(session.get().save.state).toBe("saved");
  });

  test("正在按用户的选择处理冲突时画布崩溃：崩溃那一刻的内容不应被存上去", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    server.put(snapshotOf({ id: "p1", name: "第 1 页", nodes: [imageNode("a", { x: 500 })], edges: [] }));
    move(session, 1);
    await advance(2_000);
    expect(session.get().save.state).toBe("conflict");
    server.before = async (call) => { if (call.method === "GET") await sleep(1_000); };
    const choosing = session.resolveConflict("mine");
    await advance(100);
    session.crash();
    await advance(5_000);
    await choosing;
    expect(session.get().save.state).toBe("stopped");
    expect(storedX()).toBe(500);
  });

  test("崩溃以后：不再有任何请求，也不再让人以为“还没存完，回来接着用这一份”", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    move(session, 1);
    session.crash();
    session.detach();
    await advance(20_000);
    expect(server.saves().length).toBe(0);
    expect(session.unfinished).toBe(false);
  });

  test("内容过大：不循环重试，说明原因，改小后能存上", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    session.store.edit((pages) => changePage(pages, "p1", (page) => addNodes(page, [{ id: "n", kind: "note", x: 0, y: 0, width: 10, height: 10, text: "长".repeat(5_300_000) }])));
    await advance(60_000, 500);
    expect(server.saves().length).toBe(1);
    expect(session.get().save).toEqual({ state: "rejected", message: "画布内容过大，请先删除不需要的素材后再保存" });
    session.store.undo();
    await advance(2_000);
    expect(session.get().save.state).toBe("saved");
  });

  test("两个都还没有画布的账号：甲的页面没存上的内容，不应在浏览器换成乙登录后存进乙的画布", async () => {
    const { server } = world;
    const session = await openTab(); // 甲，version 为 null
    session.store.edit((pages) => changePage(pages, pages[0].id, (page) => addNodes(page, [imageNode("secret")])));
    server.user = "u2"; // 另一个标签页里换成乙登录，乙也没有画布
    await advance(3_000);
    expect([server.rows.has("u2"), session.get().save.state, session.unsaved]).toEqual([false, "otherAccount", true]);
    const count = server.calls.length;
    session.store.undo();
    expect(session.leftover()).toBe(null); // 关页面时也不存
    session.detach();
    await advance(60_000);
    expect(server.calls.length).toBe(count);
    server.user = "u1"; // 换回来以后接着存
    session.store.redo();
    session.retrySave();
    await advance(2_000);
    expect([server.rows.size, session.get().save.state]).toEqual([1, "saved"]);
  });

  test("没收到答复、处理冲突时重新读到的是另一个账号的画布：不比较、不载入、不覆盖", async () => {
    const { server } = world;
    server.put(start());
    server.put(snapshotOf({ id: "p1", name: "乙的画布", nodes: [imageNode("b")], edges: [] }), 1, "u2");
    const session = await openTab();
    server.before = (call) => (call.method === "PUT" ? "drop" : undefined);
    move(session, 1);
    await advance(1_000);
    server.user = "u2";
    await advance(10_000);
    expect(session.get().save.state).toBe("otherAccount");
    server.user = "u1";
    server.before = () => undefined;
    server.put(snapshotOf({ id: "p1", name: "别处", nodes: [imageNode("a", { x: 500 })], edges: [] }));
    session.retrySave();
    await advance(2_000);
    expect(session.get().save.state).toBe("conflict");
    for (const choice of ["latest", "mine", "both"] as const) {
      server.user = "u2";
      await session.resolveConflict(choice);
      expect([session.get().save.state, session.store.page().name]).toEqual(["otherAccount", "第 1 页"]);
      server.user = "u1";
      session.retrySave();
      await advance(2_000);
      expect(session.get().save.state).toBe("conflict");
    }
    expect((server.row("u2").snapshot as CanvasSnapshot).pages[0].name).toBe("乙的画布");
  });

  test("409 之后绝不用服务器的当前版本自动重发；重新读取失败时也不会", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    server.put(snapshotOf({ id: "p1", name: "第 1 页", nodes: [imageNode("a", { x: 500 })], edges: [] }));
    server.before = (call) => (call.method === "GET" ? "drop" : undefined);
    move(session, 1);
    await advance(60_000);
    expect(session.get().save.state).toBe("retrying");
    server.before = () => undefined;
    await advance(20_000);
    expect(session.get().save.state).toBe("conflict");
    expect(server.saves().every((call) => call.body?.baseVersion === "cver_1")).toBe(true);
    expect(storedX()).toBe(500);
    const count = server.calls.length;
    move(session, 2);
    session.retrySave();
    session.detach();
    await advance(60_000);
    expect(server.calls.length).toBe(count);
    await turn();
  });
});

describe("一次保存的结果", () => {
  test("连续失败时逐次加长间隔，成功后从头算", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    server.before = (call) => (call.method === "PUT" ? new Response("{}", { status: 429 }) : undefined);
    move(session, 1);
    await advance(40_000);
    const gaps = () => server.saves().map((call) => call.at).map((at, index, all) => (index ? Math.round((at - all[index - 1]) / 100) / 10 : 0)).slice(1);
    expect(gaps().slice(0, 4)).toEqual([2.8, 5.6, 10, 10]);
    server.before = () => undefined;
    await advance(10_000);
    expect(session.get().save.state).toBe("saved");
    const count = server.saves().length;
    server.before = (call) => (call.method === "PUT" ? new Response("{}", { status: 429 }) : undefined);
    move(session, 2);
    await advance(5_000);
    expect(gaps().slice(count, count + 1)).toEqual([2.8]);
  });

  test("失败期间编辑不提前重试，也不推后", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    server.before = (call) => (call.method === "PUT" ? new Response("{}", { status: 429 }) : undefined);
    move(session, 1);
    await advance(950);
    for (let index = 2; index < 30; index += 1) { move(session, index); await advance(100); }
    expect(server.saves().map((call) => Math.round((call.at - server.saves()[0].at) / 100) / 10)).toEqual([0, 2.8]);
  });

  test("请求丢了、别处又没存过：读一次，在原来的版本上重发", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    let lost = false;
    server.before = (call) => { if (call.method === "PUT" && !lost) { lost = true; return "drop"; } return undefined; };
    const loads = server.calls.length;
    move(session, 1);
    await advance(5_000);
    expect(server.calls.slice(loads).map((call) => call.method)).toEqual(["PUT", "GET", "PUT"]);
    expect([storedX(), session.get().save.state]).toEqual([1, "saved"]);
  });

  test("丢的请求在读完以后才到：和自己的冲突认得出来", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    let lost: unknown = null;
    server.before = (call) => {
      if (call.method === "PUT" && !lost) { lost = call.body?.snapshot; return "drop"; }
      if (call.method === "PUT" && lost !== "arrived") { server.put(lost); lost = "arrived"; }
      return undefined;
    };
    move(session, 1);
    await advance(10_000);
    expect([storedX(), session.get().save.state, server.row().version]).toEqual([1, "saved", "cver_2"]);
  });

  test("请求丢了、期间别处存过：冲突，不覆盖", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    server.before = (call) => { if (call.method !== "PUT") return undefined; server.put(snapshotOf({ id: "p1", name: "第 1 页", nodes: [imageNode("a", { x: 500 })], edges: [] })); return "drop"; };
    move(session, 1);
    await advance(10_000);
    expect([storedX(), session.get().save.state, server.saves().length]).toEqual([500, "conflict", 1]);
  });

  test("两边存的内容一模一样：不算冲突", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    move(session, 1);
    server.put(session.store.snapshot());
    await advance(2_000);
    expect([session.get().save.state, server.saves().length]).toEqual(["saved", 1]);
  });

  test("界面在任何一种状态下出错，都不影响保存", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    const { error } = console;
    let logged = 0;
    console.error = () => { logged += 1; };
    let broken = true;
    session.subscribe(() => { if (broken) throw new Error("界面里的错误"); });
    expect(() => move(session, 1)).not.toThrow();
    await advance(2_000);
    move(session, 2);
    await advance(2_000);
    broken = false;
    console.error = error;
    expect([storedX(), logged]).toEqual([2, 6]); // 每次保存通知三次：待保存、保存中、已保存
  });

  test("停下以后不能再恢复", async () => {
    let requests = 0;
    const answer = async () => { requests += 1; return { ownerId: "u1", version: "v2", format: 1, updatedAt: null, snapshot: null }; };
    const states: string[] = [];
    const saver = new CanvasSaver("u1", "v1", { read: () => "{}", load: answer, save: answer, onStatus: ({ state }) => states.push(state), onSaved: () => undefined, onConflict: () => undefined });
    saver.changed();
    saver.stop("画布出错");
    saver.changed();
    saver.accept();
    saver.unblock();
    saver.hold("看不懂");
    saver.saveOver("v1");
    saver.reset("v1");
    saver.block();
    await advance(60_000);
    expect([requests, states, saver.unsaved, saver.leftover()]).toEqual([0, ["pending", "stopped"], false, null]);
  });

  test("正在保存时离开：存完接着存后来的改动", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    server.before = async (call) => { if (call.method === "PUT") await sleep(500); };
    move(session, 1);
    await advance(1_000);
    move(session, 2);
    session.detach();
    await advance(1_200);
    expect([storedX(), server.mostSaves, session.unfinished]).toEqual([2, 1, false]);
  });

  test("页面太旧：停止保存，不再重试", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    server.before = (call) => (call.method === "PUT" ? new Response(JSON.stringify({ error: "请刷新页面后再编辑" }), { status: 428 }) : undefined);
    move(session, 1);
    await advance(5_000);
    move(session, 2);
    await advance(60_000);
    expect([server.saves().length, session.get().save]).toEqual([1, { state: "stopped", message: "请刷新页面后再编辑" }]);
  });
});

describe("请求", () => {
  const problem = (run: Promise<unknown>) => run.then(() => "没有出错", (caught: CanvasRequestError) => [caught.message, caught.status]);

  test("保存带齐四个字段；读取和保存都有超时，内容大的多等一会儿", async () => {
    const { server } = world;
    server.put(start());
    await saveCanvas({ ownerId: "u1", baseVersion: "cver_1", content: '{"pages":[]}' });
    expect(server.saves()[0].body).toEqual({ ownerId: "u1", baseVersion: "cver_1", format: 1, snapshot: { pages: [] } });
    server.before = () => hang();
    const loading = problem(loadCanvas());
    const saving = problem(saveCanvas({ ownerId: "u1", baseVersion: "cver_2", content: "{}" }));
    let done = 0;
    void loading.then(() => { done += 1; });
    void saving.then(() => { done += 1; });
    await advance(29_000);
    expect(done).toBe(0);
    await advance(2_000);
    expect(done).toBe(1);
    await advance(16_000);
    expect([await loading, await saving]).toEqual(Array(2).fill(["连不上服务器", null]));
    expect([saveTimeoutFor(0), saveTimeoutFor(5_000_000)]).toEqual([45_000, 295_000]);
  });

  test("网关的错误页、没有内容的成功答复都算没存上", async () => {
    const { server } = world;
    server.before = () => badGateway();
    expect(await problem(loadCanvas())).toEqual(["网站暂时没有答复，可能正在重启", 502]);
    server.before = () => new Response("<html>登录</html>", { status: 200 });
    expect(await problem(saveCanvas({ ownerId: "u1", baseVersion: null, content: "{}" }))).toEqual(["网站暂时没有答复，可能正在重启", 502]);
  });

  test("关闭页面时的最后一次保存：同样带齐字段，太大的不发", async () => {
    expect(saveCanvasOnExit({ ownerId: "u1", baseVersion: null, content: '{"pages":[]}' })).toBe(true);
    await turn();
    expect(world.server.saves()[0].body).toEqual({ ownerId: "u1", baseVersion: null, format: 1, snapshot: { pages: [] } });
    expect(saveCanvasOnExit({ ownerId: "u1", baseVersion: null, content: JSON.stringify("长".repeat(30_000)) })).toBe(false);
    expect(world.server.saves().length).toBe(1);
  });

  test("关闭页面时的保存带 keepalive，否则页面一关请求就被取消", () => {
    const sent: Array<RequestInit | undefined> = [];
    globalThis.fetch = (async (_url: string, init?: RequestInit) => { sent.push(init); return new Response("{}"); }) as typeof fetch;
    saveCanvasOnExit({ ownerId: "u1", baseVersion: null, content: "{}" });
    expect(sent.map((init) => [init?.method, init?.keepalive])).toEqual([["PUT", true]]);
  });

  test("每个接口的请求方法和地址；任务编号要转义", async () => {
    const sent: string[] = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => { sent.push(`${init?.method ?? "GET"} ${url}`); return new Response(JSON.stringify({ project: {}, task: {}, taskId: "t" })); }) as typeof fetch;
    const canvas = { ownerId: "u1", baseVersion: null, content: "{}" };
    await loadCanvas();
    await saveCanvas(canvas);
    saveCanvasOnExit(canvas);
    await fetchTask("a/b?c");
    await cancelTask("a/b?c");
    await createTask({}, "u1");
    await uploadImage(new File(["x"], "a.png"), "u1");
    expect(sent).toEqual([
      "GET /api/canvas-project", "PUT /api/canvas-project", "PUT /api/canvas-project", "GET /api/generation-tasks/a%2Fb%3Fc",
      "POST /api/generation-tasks/a%2Fb%3Fc/cancel", "POST /api/generation-tasks", "POST /api/source-images",
    ]);
  });

  test("调用者取消时，请求马上中断", async () => {
    world.server.before = () => hang();
    const controller = new AbortController();
    let ended = false;
    void loadCanvas(controller.signal).catch(() => { ended = true; });
    await advance(100);
    expect(ended).toBe(false);
    controller.abort();
    await turn();
    expect(ended).toBe(true);
  });

  test("答复里的服务器时间用来校准任务用时", async () => {
    const answer = (date: string) => new Response(JSON.stringify({ project: { ownerId: "u1", version: null, format: null, updatedAt: null, snapshot: null } }), { headers: { date } });
    for (const year of [2031, 2032]) {
      world.server.before = () => answer(`Thu, 01 Jan ${year} 00:01:00 GMT`);
      await loadCanvas();
      const elapsed = elapsedSince("task_clock", `${year}-01-01T00:00:00.000Z`, performance.now()) ?? 0;
      expect(Math.abs(elapsed - 60_000)).toBeLessThan(2_000);
    }
  });

  test("上传图片也有超时：网络卡死时不会一直占着", async () => {
    world.server.before = () => hang();
    globalThis.fetch = ((_url: string, init?: RequestInit) => new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))))) as typeof fetch;
    let ended = "";
    void uploadImage(new File(["x"], "a.png", { type: "image/png" }), "u1").catch((caught: Error) => { ended = caught.message; });
    await advance(59_000);
    expect(ended).toBe("");
    await advance(2_000);
    expect(ended).toBe("等待超时");
    expect(uploadTimeoutFor(20 * 1024 * 1024)).toBeLessThan(500_000);
  });

  test("上传大图时多等一会儿；字段名和服务器约定的一致", async () => {
    let form: FormData | undefined;
    globalThis.fetch = ((_url: string, init?: RequestInit) => { form = init?.body as FormData; return new Promise((_, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError")))); }) as typeof fetch;
    let ended = false;
    void uploadImage(new File([new Uint8Array(5_000_000)], "大图.png", { type: "image/png" }), "u1").catch(() => { ended = true; });
    await advance(150_000, 500);
    expect(ended).toBe(false);
    await advance(11_000, 500);
    expect(ended).toBe(true);
    expect([...form!.keys()].sort()).toEqual(["image", "ownerId"]);
    expect([form!.get("ownerId"), (form!.get("image") as File).size]).toEqual(["u1", 5_000_000]);
  });
});

describe("几件事同时让保存停下", () => {
  /** 直接用保存器：服务器的答复由测试给 */
  const saverWith = (version = "v1") => {
    const states: string[] = [];
    const answers: Array<{ resolve: () => void; reject: (caught: unknown) => void }> = [];
    const server = { ownerId: "u1", version, format: 1, updatedAt: null, snapshot: {} as unknown };
    const seen = { saves: 0, saved: 0 };
    let content = "{}";
    const saver = new CanvasSaver("u1", version, {
      read: () => content,
      load: async () => ({ ...server }),
      save: () => { seen.saves += 1; return new Promise((resolve, reject) => { answers.push({ resolve: () => { server.version = `v${seen.saves + 1}`; resolve({ ...server }); }, reject }); }); },
      onStatus: ({ state }) => { if (states.at(-1) !== state) states.push(state); },
      onSaved: () => { seen.saved += 1; },
      onConflict: () => undefined,
    });
    return { saver, states, answers, server, seen, write: (next: string) => { content = next; saver.changed(); } };
  };
  const lost = () => new CanvasRequestError("连不上服务器", null);

  test("在途的保存在换账号之后才回来：成功的记为已存，失败的留着，状态都停在“换了账号”，换回来接着存", async () => {
    for (const outcome of ["saved", "lost", "signedOut", "tooLarge", "stillForeign"] as const) {
      const { answers, saver, seen, states, write } = saverWith();
      write('{"a":1}');
      await advance(1_000);
      saver.block();
      if (outcome === "saved") {
        answers[0].resolve();
      } else {
        answers[0].reject(outcome === "lost" ? lost() : new CanvasRequestError("", { signedOut: 401, tooLarge: 413, stillForeign: 412 }[outcome]));
      }
      await advance(120_000, 500);
      expect([outcome, states.at(-1), seen.saves, saver.unsaved]).toEqual([outcome, "otherAccount", 1, outcome !== "saved"]);
      saver.unblock();
      await advance(1_000);
      expect([outcome, seen.saves]).toEqual([outcome, outcome === "saved" ? 1 : 2]);
      answers[1]?.resolve();
      await advance(1_000);
      expect([outcome, states.at(-1), saver.unsaved]).toEqual([outcome, "saved", false]);
    }
  });

  test("看不懂的内容、换账号、冲突同时有：解除一件，另一件还在就仍然不保存", async () => {
    const { answers, saver, seen, states, write } = saverWith();
    saver.hold("看不懂");
    write('{"a":1}');
    saver.block();
    saver.unblock();
    await advance(5_000);
    expect([states.at(-1), seen.saves]).toEqual(["held", 0]);
    saver.block();
    saver.accept(); // 换账号期间同意的
    await advance(5_000);
    expect([states.at(-1), seen.saves]).toEqual(["otherAccount", 0]);
    saver.unblock();
    await advance(1_000);
    expect(seen.saves).toBe(1);
    answers[0].resolve();
    await advance(100);
    expect(states.at(-1)).toBe("saved");
  });

  test("冲突还没选就换了账号，再换回来：仍然要选，不会自己存上去", async () => {
    const { answers, saver, seen, server, states, write } = saverWith();
    write('{"a":1}');
    await advance(1_000);
    server.version = "elsewhere";
    server.snapshot = { b: 1 };
    answers[0].reject(new CanvasRequestError("别处存过", 409));
    await advance(100);
    expect(states.at(-1)).toBe("conflict");
    saver.block();
    saver.unblock();
    await advance(60_000, 500);
    expect([states.at(-1), seen.saves]).toEqual(["conflict", 1]);
    saver.saveOver("elsewhere");
    await advance(100);
    expect(seen.saves).toBe(2);
  });

  test("处理冲突只解除冲突：还有看不懂的内容、或换了账号时，仍然不保存", async () => {
    for (const [reason, solve] of [["held", "mine"], ["held", "latest"], ["foreign", "mine"], ["foreign", "latest"]] as const) {
      const { answers, saver, seen, server, states, write } = saverWith();
      write('{"a":1}');
      await advance(1_000);
      server.version = "elsewhere";
      answers[0].reject(new CanvasRequestError("别处存过", 409));
      await advance(100);
      expect(states.at(-1)).toBe("conflict");
      if (reason === "held") saver.hold("看不懂"); else saver.block();
      if (solve === "mine") saver.saveOver("elsewhere"); else saver.reset("elsewhere");
      write('{"a":2}');
      await advance(30_000, 500);
      const label = reason === "held" ? "held" : "otherAccount";
      expect([reason, solve, states.at(-1), seen.saves]).toEqual([reason, solve, label, 1]);
      if (reason === "held") saver.accept(); else saver.unblock();
      await advance(1_000);
      expect([reason, solve, seen.saves, states.at(-1)]).toEqual([reason, solve, 2, "saving"]);
    }
  });

  test("停着的时候又改了：状态没变也要通知，外面才知道从现在起关页面会丢内容", async () => {
    for (const reason of ["held", "otherAccount"]) {
      let told = 0;
      const saver = new CanvasSaver("u1", "v1", { read: () => "{}", load: () => hang(), save: () => hang(), onStatus: () => { told += 1; }, onSaved: () => undefined, onConflict: () => undefined });
      if (reason === "held") saver.hold("看不懂"); else saver.block();
      expect([told, saver.stuck]).toEqual([1, false]);
      saver.changed();
      expect([told, saver.stuck]).toEqual([2, true]);
    }
  });

  test("先问服务器的途中停下来，那份没有发出去：仍算没存，解除以后接着存", async () => {
    const answers: Array<() => void> = [];
    let saves = 0;
    const server = { ownerId: "u1", version: "v1", format: 1, updatedAt: null, snapshot: {} };
    const saver = new CanvasSaver("u1", "v1", {
      read: () => '{"a":1}',
      load: () => new Promise((resolve) => { answers.push(() => resolve(server)); }),
      save: async () => { saves += 1; if (saves === 1) throw new CanvasRequestError("请先登录", 401); return server; },
      onStatus: () => undefined, onSaved: () => undefined, onConflict: () => undefined,
    });
    saver.changed();
    await advance(1_000); // 登录过期，下一次先问
    saver.flush();
    await turn();
    saver.block();
    answers[0]();
    await turn();
    expect([saves, saver.unsaved, saver.stuck]).toEqual([1, true, true]);
    saver.unblock();
    await turn();
    answers[1]?.();
    await turn();
    expect([saves, saver.unsaved]).toEqual([2, false]);
  });

  test("停用以后，在途的保存回来不再处理，也没有留下计时器", async () => {
    for (const outcome of ["saved", "lost"] as const) {
      const { answers, saver, seen, states, write } = saverWith();
      write('{"a":1}');
      await advance(1_000);
      saver.stop("画布出错");
      if (outcome === "saved") answers[0].resolve(); else answers[0].reject(lost());
      await advance(120_000, 500);
      expect([states.at(-1), seen, saver.unsaved]).toEqual(["stopped", { saves: 1, saved: 0 }, false]);
    }
    const timers = new Set<unknown>();
    const { clearTimeout: clear, setTimeout: set } = globalThis;
    globalThis.setTimeout = ((run: () => void, ms: number) => { const id = set(run, ms); timers.add(id); return id; }) as typeof setTimeout;
    globalThis.clearTimeout = ((id: number) => { timers.delete(id); clear(id); }) as typeof clearTimeout;
    const { saver, write } = saverWith();
    write("{}");
    expect(timers.size).toBe(1);
    saver.stop();
    globalThis.setTimeout = set;
    globalThis.clearTimeout = clear;
    expect(timers.size).toBe(0);
  });
});

describe("正在保存的时候", () => {
  const slow = async (): Promise<CanvasSession> => {
    world.server.put(start());
    const session = await openTab();
    world.server.before = async (call) => { if (call.method === "PUT") await sleep(3_000); };
    move(session, 1);
    await advance(1_500);
    expect(session.get().save.state).toBe("saving");
    return session;
  };

  test("离开：还不算存好，回来接着用这一份", async () => {
    const session = await slow();
    expect([session.unsaved, session.unfinished, session.stuck]).toEqual([true, true, false]);
    await advance(3_000);
    expect([session.unsaved, session.unfinished]).toEqual([false, false]);
  });

  test("关页面：不同时再发一份，两份会互相冲突", async () => {
    const session = await slow();
    expect(session.leftover()).toBeNull();
    move(session, 2);
    expect(session.leftover()).toBeNull();
    await advance(8_000);
    expect([storedX(), world.server.mostSaves]).toEqual([2, 1]);
  });
});

describe("“存不上”从什么时候算到什么时候", () => {
  test("失败过一次就一直算，包括正在重试的时候，直到真的存好；平常几秒内存好的不算", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    const seen: string[] = [];
    session.subscribe(() => { const text = `${session.get().save.state} ${session.stuck}`; if (seen.at(-1) !== text) seen.push(text); });
    move(session, 1);
    await advance(2_000);
    expect(seen).toEqual(["pending false", "saving false", "saved false"]);
    seen.length = 0;
    server.before = async (call) => { await sleep(500); return call.method === "PUT" ? "drop" : undefined; };
    move(session, 2);
    await advance(20_000, 200);
    expect(new Set(seen)).toEqual(new Set(["pending false", "saving false", "retrying true", "saving true"]));
    server.before = () => undefined;
    await advance(12_000, 200);
    expect([seen.at(-1), storedX()]).toEqual(["saved false", 2]);
    move(session, 3); // 存好以后从头算
    expect([session.get().save.state, session.stuck]).toEqual(["pending", false]);
  });

  test("载入最新以后从头算", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    server.put(start());
    move(session, 1);
    await advance(2_000);
    expect([session.get().save.state, session.stuck]).toEqual(["conflict", true]);
    await session.resolveConflict("latest");
    expect(session.stuck).toBe(false);
    move(session, 2);
    expect([session.get().save.state, session.stuck]).toEqual(["pending", false]);
  });

  test("内容过大、改小以后还没存好的那一会儿也算", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    server.before = (call) => (call.method === "PUT" ? new Response(JSON.stringify({ error: "过大" }), { status: 413 }) : undefined);
    move(session, 1);
    await advance(2_000);
    expect([session.get().save.state, session.stuck]).toEqual(["rejected", true]);
    move(session, 2);
    expect([session.get().save.state, session.stuck]).toEqual(["pending", true]);
    server.before = () => undefined;
    await advance(2_000);
    expect(session.stuck).toBe(false);
  });
});

test("登录回来以后只先问那一次，之后的保存照常直接发", async () => {
  const { server } = world;
  server.put(start());
  const session = await openTab();
  server.user = null;
  move(session, 1);
  await advance(2_000);
  server.user = "u1";
  session.retrySave();
  await advance(1_000);
  const loads = () => server.calls.filter((call) => call.method === "GET" && call.url === "/api/canvas-project").length;
  const before = loads();
  for (const x of [2, 3, 4]) { move(session, x); await advance(2_000); }
  expect([storedX(), loads() - before]).toEqual([4, 0]);
});

describe("不知道结果的保存", () => {
  test("连着两次都没有答复，先发的那份后来才到：仍认得出是自己存的", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    const lost: unknown[] = [];
    server.before = (call) => { if (call.method === "PUT") { lost.push(call.body?.snapshot); return "drop"; } return undefined; };
    move(session, 1);
    await advance(1_500);
    move(session, 2);
    await advance(4_000);
    expect(lost.length).toBe(2);
    server.before = () => undefined;
    server.put(lost[0]);
    await advance(20_000);
    expect([storedX(), session.get().save.state]).toEqual([2, "saved"]);
  });

  test("服务器上的内容一样，但是用更新的格式存的：算冲突，不能认作自己存的", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    let sent: unknown;
    server.before = (call) => { if (call.method === "PUT") { sent = call.body?.snapshot; return "drop"; } return undefined; };
    move(session, 1);
    await advance(1_500);
    server.before = () => undefined;
    server.put(sent, 2);
    await advance(10_000);
    expect([session.get().save.state, server.row().format]).toEqual(["conflict", 2]);
  });

  test("载入最新以后，以前那些不知道结果的内容不再算数：关页面时能存最后一份", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    server.before = (call) => (call.method === "PUT" ? "drop" : undefined);
    move(session, 1);
    await advance(1_500);
    server.before = () => undefined;
    server.put(start());
    await advance(10_000);
    expect(session.get().save.state).toBe("conflict");
    await session.resolveConflict("latest");
    move(session, 3);
    expect(session.leftover()?.baseVersion).toBe(server.row().version);
  });

  test("内容过大不算网络失败：改小后再断网，从最短的间隔重试", async () => {
    const { server } = world;
    server.put(start());
    const session = await openTab();
    let answer: "drop" | Response = "drop";
    server.before = (call) => (call.method === "PUT" ? (answer instanceof Response ? answer.clone() : answer) : undefined);
    move(session, 1);
    await advance(15_000);
    answer = new Response(JSON.stringify({ error: "画布内容过大" }), { status: 413 });
    await advance(12_000);
    expect(session.get().save.state).toBe("rejected");
    answer = "drop";
    const before = server.saves().length;
    move(session, 2);
    await advance(1_000);
    expect(server.saves().length - before).toBe(1);
    await advance(3_000); // 第一次重试等 2.8 秒
    expect(server.saves().length - before).toBe(2);
  });
});

describe("内容和上次存上的一样", () => {
  const open = async (): Promise<CanvasSession> => { world.server.put(start()); return openTab(); };
  const puts = () => world.server.saves().length;

  test("改了又改回去：不发请求，显示已保存，也不算没存；真的不一样时照常存", async () => {
    const session = await open();
    move(session, 1);
    session.undo();
    expect(session.unsaved).toBe(true); // 还没看过
    await advance(2_000);
    expect([puts(), session.get().save.state, session.unsaved, session.stuck]).toEqual([0, "saved", false, false]);
    move(session, 1);
    await advance(2_000);
    expect([puts(), storedX()]).toEqual([1, 1]);
    move(session, 2);
    session.undo();
    await advance(2_000);
    expect([puts(), session.get().save.state]).toEqual([1, "saved"]);
    session.undo(); // 和最早打开时一样，但和最近存上的不一样
    await advance(2_000);
    expect([puts(), storedX()]).toEqual([2, 0]);
  });

  test("存过而不知道结果时改回去：照样要存，服务器上可能已经是改过的那份", async () => {
    for (const outcome of ["drop", 401, 413] as const) {
      const session = await open();
      const before = puts();
      world.server.after = (call) => (call.method === "PUT" && outcome === "drop" ? "drop" : undefined); // 存进去了，答复丢了
      world.server.before = (call) => (call.method === "PUT" && outcome !== "drop" ? new Response("{}", { status: outcome }) : undefined);
      move(session, 1);
      await advance(1_000);
      expect([outcome, session.stuck]).toEqual([outcome, true]);
      session.undo();
      expect([outcome, session.stuck]).toEqual([outcome, true]); // 改回去了也算，直到真的存上
      world.server.after = () => undefined;
      world.server.before = () => undefined;
      session.retrySave();
      await advance(20_000, 200);
      expect([outcome, storedX(), session.stuck, puts() > before + 1]).toEqual([outcome, 0, false, true]);
      session.close();
    }
  });

  test("关页面时发过最后一份、页面没有真的关，再改回去：照样要存", async () => {
    const session = await open();
    move(session, 1);
    saveCanvasOnExit(session.leftover()!);
    await turn();
    expect(storedX()).toBe(1);
    session.undo();
    await advance(5_000);
    expect([storedX(), session.get().save.state]).toEqual([0, "saved"]);
  });

  test("冲突后选了“用这里的覆盖”，而这里和上次存上的一样：照样要存；载入最新后改了又改回去就不用", async () => {
    const session = await open();
    world.server.put(snapshotOf({ id: "p1", name: "第 1 页", nodes: [imageNode("a", { x: 9 })], edges: [] }));
    move(session, 1);
    await advance(2_000);
    session.undo();
    expect(session.get().save.state).toBe("conflict");
    await session.resolveConflict("mine");
    await advance(1_000);
    expect([storedX(), session.get().save.state]).toEqual([0, "saved"]);

    const other = await open();
    world.server.put(snapshotOf({ id: "p1", name: "第 1 页", nodes: [imageNode("a", { x: 9 })], edges: [] }));
    move(other, 1);
    await advance(2_000);
    await other.resolveConflict("latest");
    const before = puts();
    move(other, 1);
    other.undo();
    await advance(2_000);
    expect([puts() - before, storedX(), other.get().save.state]).toEqual([0, 9, "saved"]);
  });

  test("任务带来的变化也要存：和上次存上的比，不和“用户没动过的样子”比", async () => {
    world.server.put(snapshotOf(waitingPage()));
    world.server.tasks.set("task_1", publicTask("succeeded", { images: [publicImage("i1"), publicImage("i2")] }));
    await openTab();
    await advance(3_000);
    expect((world.server.row().snapshot as CanvasSnapshot).pages[0].nodes.map((node) => node.kind)).toEqual(["task", "image", "image"]);
  });
});
