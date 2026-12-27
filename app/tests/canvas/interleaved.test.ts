/** 几件事交错发生时的情形。来自逻辑复审的 r6，只改了接口名；另有改动的地方单独写明 */
import { describe, expect, test } from "bun:test";
import { loadCanvas } from "../../components/canvas/canvas-api";
import type { CanvasPage, CanvasSnapshot } from "../../components/canvas/document";
import { addNodes, changePage, copyNodes, pasteNodes, placeNodes, removeNodes } from "../../components/canvas/operations";
import type { RunInput } from "../../components/canvas/operations";
import { openCanvas, startBlank } from "../../components/canvas/session";
import type { CanvasSession } from "../../components/canvas/session";
import type { PublicTask } from "../../lib/types";
import { imageNode, publicImage, publicTask, slotNode, snapshotOf, waitingPage } from "../fixtures/canvas";
import { ApiError, advance, attachTo, hang, kinds, openTab, services, sleep, createWorld } from "./world";

const world = createWorld();
const run: RunInput = { prompt: "一只猫", mode: "text_to_image", size: "auto", resolution: "auto", quality: "", quantity: 2, modelId: "m", modelName: "模型", referenceIds: [] };
const blank = (id = "p1", name = "第 1 页"): CanvasPage => ({ id, name, nodes: [], edges: [] });
const stored = () => world.server.row().snapshot as CanvasSnapshot;
const shown = (session: CanvasSession) => kinds(session.store.get());
const running = (id: string): PublicTask => publicTask("processing", { id, images: [], quantity: 2 });
const add = (id: string) => { world.server.tasks.set(id, running(id)); };
const finish = (id: string, extra: Partial<PublicTask> = {}) =>
  Object.assign(world.server.tasks.get(id)!, { status: "succeeded", progressStage: "completed", images: [1, 2].map((n) => publicImage(`${id}_${n}`, { taskId: id })), ...extra });
const submit = (session: CanvasSession, id: string, ms: number) =>
  session.submit(run, { x: 0, y: 900 }, async () => { await sleep(ms); add(id); return { ...running(id) }; }, () => undefined);
const imagesOf = (snapshot: Pick<CanvasSnapshot, "pages">, taskId: string) => new Set(snapshot.pages.flatMap((page) => page.nodes.flatMap((node) => (node.kind === "image" && node.taskId === taskId ? [node.imageId] : [])))).size;

describe("“先不保存，等用户同意”能不能被绕过", () => {
  const withUnknown = () => ({ pages: [{ ...blank(), nodes: [imageNode("a"), { id: "v", kind: "video", x: 0, y: 0, width: 10, height: 10 }] }], pageId: "p1", viewports: {} });
  const hasUnknown = () => stored().pages[0].nodes.some((node) => node.id === "v");

  test("【G1a】有看不懂的内容时，换过账号再换回来：没有同意去掉之前仍不能保存", async () => {
    world.server.put(withUnknown());
    const session = await openTab();
    session.store.edit((pages) => changePage(pages, "p1", (page) => addNodes(page, [imageNode("new")])));
    await advance(2_000);
    expect([session.get().save.state, hasUnknown()]).toEqual(["held", true]);
    session.checkAccount("u2");
    session.checkAccount("u1");
    await advance(5_000);
    expect([session.get().save.state, hasUnknown()]).toEqual(["held", true]);
  });

  test("【G1b】同上，换账号是查任务时发现的，回来时标签页重新可见", async () => {
    const { server } = world;
    server.put({ ...withUnknown(), pages: [{ ...withUnknown().pages[0], nodes: [...withUnknown().pages[0].nodes, slotNode("s", { taskId: "task_1" })] }] });
    add("task_1");
    const session = await openTab();
    server.user = "u2";
    server.before = (call) => (call.url.includes("task_1") && server.user === "u2" ? new Response("{}", { status: 403 }) : undefined);
    await advance(5_000);
    expect(session.get().save.state).toBe("otherAccount");
    server.user = "u1";
    session.retrySave();
    finish("task_1"); // 结果放上来就算有改动
    await advance(5_000);
    expect(hasUnknown()).toBe(true);
  });
});

describe("“两份都留”的变体", () => {
  /** 提交已经存下（带提交编号），别的标签页在它上面又存过，这里只有另一个任务完成 */
  const inFlight = async (elsewhere: (pages: CanvasPage[]) => CanvasPage[]) => {
    const { server } = world;
    add("task_1");
    server.put(snapshotOf(waitingPage()));
    const session = await openTab();
    const submitted = submit(session, "task_2", 8_000);
    await advance(2_000);
    server.put({ ...stored(), pages: elsewhere(stored().pages) });
    finish("task_1");
    await advance(4_000);
    expect(session.get().save.state).toBe("conflict");
    return { session, submitted };
  };
  const failedThere = (pages: CanvasPage[]) => pages.map((page) => ({ ...page, nodes: page.nodes.map((node) => ("taskId" in node && node.taskId?.startsWith("submit_") ? { ...node, taskId: "", status: "failed" as const, error: "离开画布时还没有收到提交结果" } : node)) })) as CanvasPage[];

  test("【H1】提交还没答复时选“两份都留”（别的标签页打开过，把它标成了失败）：结果应当还有地方放", async () => {
    const { session, submitted } = await inFlight(failedThere);
    await session.resolveConflict("both");
    await advance(6_000);
    await submitted;
    finish("task_2");
    await advance(5_000);
    expect({ here: imagesOf(session.store.get(), "task_2"), saved: imagesOf(stored(), "task_2") }).toEqual({ here: 2, saved: 2 });
  });

  test("【H2】同上，别处把它删掉了", async () => {
    const { session, submitted } = await inFlight((pages) => pages.map((page) => removeNodes(page, page.nodes.filter((node) => "taskId" in node && node.taskId?.startsWith("submit_")).map((node) => node.id))));
    await session.resolveConflict("both");
    await advance(6_000);
    await submitted;
    finish("task_2");
    await advance(5_000);
    expect(imagesOf(session.store.get(), "task_2")).toBe(2);
  });

  test("【H3】同上，等答复回来以后再选：结果在", async () => {
    const { session, submitted } = await inFlight(failedThere);
    await advance(6_000);
    await submitted;
    await session.resolveConflict("both");
    finish("task_2");
    await advance(5_000);
    expect([imagesOf(session.store.get(), "task_2"), imagesOf(stored(), "task_2")]).toEqual([2, 2]);
  });

  const variants = () => {
    const other = blank("p2", "第 2 页");
    const split: CanvasPage[] = [removeNodes(waitingPage(), ["s2"]), { ...other, nodes: [slotNode("s2")] }];
    const cases: Array<{ name: string; start: CanvasPage[]; there: CanvasPage[]; partial?: boolean; late?: boolean }> = [
      { name: "整页没了", start: [waitingPage(), other], there: [other] },
      { name: "同页没有位置", start: [waitingPage(), other], there: [blank(), other] },
      { name: "只剩一个位置", start: [waitingPage(), other], there: [removeNodes(waitingPage(), ["s1"]), other] },
      { name: "只剩任务节点", start: [waitingPage(), other], there: [removeNodes(waitingPage(), ["s1", "s2"]), other] },
      { name: "图分在两页，第二页没了", start: split, there: [split[0]] },
      { name: "图分在两页，都没了", start: split, there: [blank("p9", "别的")] },
      { name: "部分结果", start: [waitingPage(), other], there: [other], partial: true },
      { name: "选的时候才完成", start: [waitingPage(), other], there: [other], late: true },
    ];
    return cases;
  };
  for (const { late, name, partial, start, there } of variants()) {
    test(`【H4】${name}`, async () => {
      const { server } = world;
      add("task_1");
      server.put(snapshotOf(...start));
      const session = await openTab();
      await advance(300);
      server.put(snapshotOf(...there));
      const done = () => finish("task_1", partial ? { images: [publicImage("task_1_1")], errorMessage: "只生成了 1 / 2 张" } : {});
      if (late) {
        session.store.edit((pages) => changePage(pages, "p2", (page) => addNodes(page, [imageNode("mine")])));
        await advance(3_000);
        server.before = async (call) => { if (call.url === "/api/canvas-project" && call.method === "GET") { done(); await sleep(2_500); } };
      } else {
        done();
        await advance(5_000);
      }
      expect([name, session.get().save.state]).toEqual([name, "conflict"]);
      const choosing = session.resolveConflict("both");
      await advance(6_000);
      await choosing;
      server.before = () => undefined;
      await advance(6_000);
      expect([name, session.get().save.state, imagesOf(session.store.get(), "task_1"), imagesOf(stored(), "task_1")]).toEqual([name, "saved", partial ? 1 : 2, partial ? 1 : 2]);
      session.close();
    });
  }

  test("【H5】连着两次：第一次“两份都留”又撞上别处保存，且那一份也没有位置", async () => {
    const { server } = world;
    add("task_1");
    server.put(snapshotOf(waitingPage()));
    const session = await openTab();
    await advance(300);
    server.put(snapshotOf(blank()));
    finish("task_1");
    await advance(5_000);
    let again = true;
    server.before = (call) => { if (call.method === "PUT" && again) { again = false; server.put(snapshotOf({ ...blank(), nodes: [imageNode("z")] })); } };
    await session.resolveConflict("both");
    await advance(3_000);
    expect(session.get().save.state).toBe("conflict");
    await session.resolveConflict("both");
    await advance(3_000);
    expect([session.get().save.state, imagesOf(stored(), "task_1"), stored().pages.length, stored().pages[0].nodes.length]).toEqual(["saved", 2, 2, 1]);
  });

  test("【H6】剪切着还没粘贴：结果出来后粘贴，图在；冲突选“两份都留”以后再粘贴也在", async () => {
    const { server } = world;
    add("task_1");
    server.put(snapshotOf(waitingPage()));
    const session = await openTab();
    const cut = copyNodes(session.store.page(), ["t", "s1", "s2"]);
    session.cut(["t", "s1", "s2"]);
    await advance(2_000);
    server.put(snapshotOf({ ...blank(), nodes: [imageNode("u")] }));
    finish("task_1");
    session.store.edit((pages) => changePage(pages, "p1", (page) => addNodes(page, [imageNode("mine")])));
    await advance(3_000);
    await session.resolveConflict("both");
    session.store.edit((pages) => pasteNodes(pages, session.store.page().id, cut, { x: 0, y: 0 }).pages);
    await advance(5_000);
    expect(imagesOf(stored(), "task_1")).toBe(2);
  });
});

describe("不该发出去的提交", () => {
  const spy = () => { let sent = 0; return { send: async () => { sent += 1; add("task_x"); return { ...running("task_x"), userId: world.server.user }; }, count: () => sent }; };

  test("【I1】页面已经知道登录的账号换了：点生成不应再提交（会扣到别人账上）", async () => {
    world.server.put(snapshotOf(blank()));
    const session = await openTab();
    session.checkAccount("u2");
    world.server.user = "u2";
    expect(session.get().save.state).toBe("otherAccount");
    const { count, send } = spy();
    await session.submit(run, { x: 0, y: 0 }, send, () => undefined).catch(() => undefined);
    expect(count()).toBe(0);
  });

  test("【I2】画布已经崩溃停用（右侧生成面板还在）：点生成不应再提交，结果没有地方放也不会存", async () => {
    world.server.put(snapshotOf(blank()));
    const session = await openTab();
    session.crash();
    const { count, send } = spy();
    await session.submit(run, { x: 0, y: 0 }, send, () => undefined).catch(() => undefined);
    expect(count()).toBe(0);
  });

  test("【I3】放好节点后移动视角出错：不应留下永远转圈的节点", async () => {
    world.server.put(snapshotOf(blank()));
    const session = await openTab();
    const { count, send } = spy();
    await session.submit(run, { x: 0, y: 0 }, send, () => { throw new Error("视角"); }).catch(() => undefined);
    await advance(10_000);
    if (count() > 0) finish("task_x");
    await advance(10_000);
    expect([shown(session).filter((kind) => kind === "task:running" || kind === "slot:loading").length, session.unfinished]).toEqual([0, false]);
  });

  test("【I4】提交请求一直没有答复（网络卡死）：不应永远停在提交中", async () => {
    world.server.put(snapshotOf(blank()));
    const session = await openTab();
    void session.submit(run, { x: 0, y: 0 }, () => hang(), () => undefined).catch(() => undefined);
    await advance(600_000, 1_000);
    expect(session.unfinished).toBe(false);
  });
});

describe("登录过期的各条路", () => {
  test("【J1】有没存的内容、又登录过期：提交遇到断网或网关错误时，也不能让外壳去查登录（查到没登录就会跳走）", async () => {
    const { server } = world;
    server.put(snapshotOf(blank()));
    let told = 0;
    const session = await openTab({ refreshAccount: () => { told += 1; } });
    server.user = null;
    session.store.edit((pages) => changePage(pages, "p1", (page) => addNodes(page, [imageNode("mine")])));
    await advance(3_000);
    expect(session.get().save.state).toBe("signedOut");
    await session.submit(run, { x: 0, y: 0 }, () => Promise.reject(new ApiError("请求失败：502", 502)), () => undefined).catch(() => undefined);
    expect([told, session.unsaved]).toEqual([0, true]);
  });

  test("【J2】新标签页用原来的账号登录、回来：接着存、接着查；其间编辑的都在", async () => {
    const { server } = world;
    add("task_1");
    server.put(snapshotOf(waitingPage()));
    let told = 0;
    const session = await openTab({ refreshAccount: () => { told += 1; } });
    await advance(2_000);
    server.user = null;
    for (let index = 0; index < 5; index += 1) { session.store.edit((pages) => changePage(pages, "p1", (page) => addNodes(page, [imageNode(`n${index}`)]))); await advance(7_000); }
    finish("task_1");
    expect([told, session.get().save.state, session.get().signedOut, session.store.page().nodes.length]).toEqual([0, "signedOut", true, 8]);
    server.user = "u1";
    session.retrySave();
    await advance(12_000);
    expect([session.get().save.state, session.get().signedOut, stored().pages[0].nodes.length, imagesOf(stored(), "task_1")]).toEqual(["saved", false, 8, 2]);
  });

  test("【J3】新标签页登录的是别人：不存进别人的画布，也不把任务标成失败；再换回来都接上", async () => {
    const { server } = world;
    add("task_1");
    server.put(snapshotOf(waitingPage()));
    server.put(snapshotOf(blank("p1", "乙的")), 1, "u2");
    const before = JSON.stringify(server.row("u2"));
    const session = await openTab();
    server.before = (call) => (call.url.includes("task_1") && server.user === "u2" ? new Response(JSON.stringify({ error: "无权访问该任务" }), { status: 403 }) : undefined);
    server.user = null;
    session.store.edit((pages) => changePage(pages, "p1", (page) => addNodes(page, [imageNode("mine")])));
    await advance(5_000);
    server.user = "u2";
    session.retrySave();
    await advance(20_000);
    expect([session.get().save.state, shown(session)[0], JSON.stringify(server.row("u2")) === before]).toEqual(["otherAccount", "task:running", true]);
    server.user = "u1";
    finish("task_1");
    session.retrySave();
    await advance(5_000);
    expect([session.get().save.state, imagesOf(stored(), "task_1"), stored().pages[0].nodes.some((node) => node.id === "mine")]).toEqual(["saved", 2, true]);
  });

  test("【J4】登录过期放着不管 10 分钟：不应一直把整份内容往上传", async () => {
    const { server } = world;
    server.put(snapshotOf(blank()));
    const session = await openTab();
    server.user = null;
    session.store.edit((pages) => changePage(pages, "p1", (page) => addNodes(page, [imageNode("mine")])));
    await advance(600_000, 200);
    expect(server.saves().length).toBeLessThan(15);
  });
});

describe("放弃旧内容", () => {
  test("【K1】确认“放弃旧内容”之前，别处已经放弃过并存了新画布：不能把那份新的无声盖掉", async () => {
    const { server } = world;
    server.put({ document: {} }, null);
    const own = services();
    const opened = openCanvas(await loadCanvas(), own); // 标签页甲看到“打不开”
    expect("unreadable" in opened && opened.unreadable).toBe("old");
    server.put(snapshotOf({ ...blank(), nodes: [imageNode("fresh")] })); // 标签页乙已经重新开始并保存
    const session = startBlank(opened, own); // use-canvas-session.ts 的 startOver 就是这一行。原来的测试照抄了旧代码里的重新读取
    attachTo(session);
    session.store.edit((pages) => changePage(pages, pages[0].id, (page) => addNodes(page, [imageNode("a")])));
    await advance(3_000);
    expect(stored().pages.flatMap((page) => page.nodes.map((node) => node.id))).toContain("fresh");
    expect(session.get().save.state).toBe("conflict"); // 由用户选
  });
});

describe("保存正在途中时发现换了账号", () => {
  const moveTo = (session: CanvasSession, x: number) => session.store.edit((pages) => changePage(pages, "p1", (page) => placeNodes(page, new Map([["a", { x }]]))));
  const storedX = () => stored().pages[0].nodes[0].x;
  /** 保存发出去 300 毫秒时页面得知换了账号，这次保存随后以 outcome 结束；然后换回原来的账号 */
  const race = async (outcome: "ok" | "drop" | number) => {
    const { server } = world;
    server.put(snapshotOf({ ...blank(), nodes: [imageNode("a")] }));
    const session = await openTab();
    server.before = async (call) => {
      if (call.method !== "PUT") return undefined;
      await sleep(1_000);
      return outcome === "drop" ? "drop" : typeof outcome === "number" ? new Response("{}", { status: outcome }) : undefined;
    };
    moveTo(session, 1);
    await advance(1_200);
    session.checkAccount("u2");
    expect(session.get().save.state).toBe("otherAccount");
    await advance(2_000);
    const during = session.get().save.state;
    server.before = () => undefined;
    session.checkAccount("u1"); // 换回来了
    session.retrySave(); // 用户也点了重试，标签页也重新可见过
    moveTo(session, 2);
    await advance(120_000, 200);
    return { during, state: session.get().save.state, unsaved: session.unsaved, x: storedX() };
  };

  test("【N1】那次保存断网失败：换回来以后应当存得上，不能停在“正在自动重试”而其实不再试", async () => {
    expect(await race("drop")).toEqual({ during: "otherAccount", state: "saved", unsaved: false, x: 2 });
  });
  test("【N2】那次保存成功了：之后的改动不能一直显示“已保存”而其实没存", async () => {
    expect(await race("ok")).toEqual({ during: "otherAccount", state: "saved", unsaved: false, x: 2 });
  });
  test("【N3】那次保存遇到 502、401、413", async () => {
    for (const status of [502, 401, 413]) expect([status, await race(status)]).toEqual([status, { during: "otherAccount", state: "saved", unsaved: false, x: 2 }]);
  });
});

describe("剪切到另一页", () => {
  test("【M1】把一个等图的位置剪切到第 2 页：两张图各放一处，不是同一张放两次", async () => {
    const { server } = world;
    add("task_1");
    server.put(snapshotOf(waitingPage(), blank("p2", "第 2 页")));
    const session = await openTab();
    const cut = copyNodes(session.store.page(), ["s2"]);
    session.cut(["s2"]);
    session.store.openPage("p2");
    session.store.edit((pages) => pasteNodes(pages, "p2", cut, { x: 0, y: 0 }).pages);
    finish("task_1");
    await advance(5_000);
    const placed = session.store.get().pages.map((page) => page.nodes.flatMap((node) => (node.kind === "image" ? [node.imageId] : [])));
    expect([placed, session.get().flash]).toEqual([[["task_1_1"], ["task_1_2"]], "生成完成，共 2 张，已放入画布。"]);
  });
});

describe("剪切着等到完成", () => {
  test("【M2】剪切一个等图的位置，任务完成以后才粘贴：粘出来的是另一张图，不是和留下的那张一样", async () => {
    for (const taken of ["s1", "s2"]) {
      const { server } = world;
      add("task_1");
      server.put(snapshotOf(waitingPage()));
      const session = await openTab();
      await advance(200);
      const cut = copyNodes(session.store.page(), [taken]);
      session.cut([taken]);
      finish("task_1");
      await advance(3_000);
      session.store.edit((pages) => pasteNodes(pages, "p1", cut, { x: 0, y: 0 }).pages);
      await advance(5_000);
      expect([taken, session.store.page().nodes.flatMap((node) => (node.kind === "image" ? [node.imageId] : [])).sort()]).toEqual([taken, ["task_1_1", "task_1_2"]]);
      session.close();
    }
  });
});

describe("查任务", () => {
  test("【L1】任务查不到、又问不到画布是谁的：重试应当逐次加长间隔", async () => {
    const { server } = world;
    server.put(snapshotOf(waitingPage())); // task_1 不存在，查询 404
    const session = await openTab();
    server.before = (call) => (call.url === "/api/canvas-project" ? "drop" : undefined);
    await advance(60_000);
    expect(shown(session)[0]).toBe("task:running");
    expect(server.calls.length).toBeLessThan(30);
  });

  test("【L2】提交没答复时点停止，然后提交失败：说明不应停在“收到后马上停止”", async () => {
    world.server.put(snapshotOf(blank()));
    const session = await openTab();
    const submitted = session.submit(run, { x: 0, y: 0 }, async () => { await sleep(1_000); throw new ApiError("积分不足", 402); }, () => undefined).catch(() => undefined);
    session.remove(session.store.page().nodes.map((node) => node.id));
    await session.stopTask(session.get().notice!.stopTaskId!);
    await advance(3_000);
    await submitted;
    expect(session.get().notice?.text ?? "").not.toContain("收到后马上停止");
  });
});
