import { describe, expect, test } from "bun:test";
import type { CanvasSnapshot } from "../../components/canvas/document";
import { addNodes, changePage, copyNodes, pasteNodes, placeNodes, removeEdge, removeNodes } from "../../components/canvas/operations";
import type { RunInput } from "../../components/canvas/operations";
import type { CanvasSession } from "../../components/canvas/session";
import type { PublicTask } from "../../lib/types";
import { imageNode, publicImage, publicTask, slotNode, snapshotOf, taskNode, waitingPage } from "../fixtures/canvas";
import { ApiError, advance, attachTo, hang, kinds, openTab, sleep, createWorld } from "./world";

const world = createWorld();
const run: RunInput = { prompt: "一只猫", mode: "text_to_image", size: "auto", resolution: "auto", quality: "", quantity: 2, modelId: "m", modelName: "模型", referenceIds: [] };
const blank = () => snapshotOf({ id: "p1", name: "第 1 页", nodes: [], edges: [] });
const shown = (session: CanvasSession) => kinds(session.store.get());
const stored = () => world.server.row().snapshot as CanvasSnapshot;
const running = (id: string): PublicTask => publicTask("processing", { id, images: [] });
const finish = (id: string, extra: Partial<PublicTask> = {}) =>
  Object.assign(world.server.tasks.get(id)!, { status: "succeeded", progressStage: "completed", images: [1, 2].map((n) => publicImage(`${id}_${n}`, { taskId: id })), ...extra });
const add = (id: string) => { world.server.tasks.set(id, running(id)); };
/** 像页面那样提交：POST 要 ms 毫秒才有答复 */
const submit = (session: CanvasSession, id: string, ms: number) =>
  session.submit(run, { x: 0, y: 0 }, async () => { await sleep(ms); add(id); return running(id); }, () => undefined);
const spinning = (snapshot: Pick<CanvasSnapshot, "pages">) => snapshot.pages.flatMap((page) => page.nodes).filter((node) => (node.kind === "task" && node.status === "running") || (node.kind === "slot" && node.status === "loading")).length;

describe("提交还没有答复时", () => {
  test("别的任务完成引起冲突：不能自动载入一份会让这次提交落空的内容", async () => {
    const { server } = world;
    add("task_1");
    server.put(snapshotOf(waitingPage()));
    const session = await openTab();
    const submitted = submit(session, "task_2", 6_000); // 网络慢
    await advance(2_000); // 没有编号的节点已经存下来了
    expect(stored().pages[0].nodes.length).toBe(6);
    // 另一个标签页在这份之上挪了一下节点并保存
    server.put({ ...stored(), pages: stored().pages.map((page) => placeNodes(page, new Map([["t", { x: 5 }]]))) });
    finish("task_1");
    await advance(6_000);
    await submitted;
    finish("task_2");
    await advance(5_000);
    const own = session.store.get().pages[0].nodes.filter((node) => node.kind === "image" && node.taskId === "task_2").length;
    expect({ state: session.get().save.state, own }).toEqual({ state: "conflict", own: 2 });
  });

  test("选“两份都留”：这里的副本里，刚发起的生成照样能接上结果", async () => {
    const { server } = world;
    server.put(blank());
    const session = await openTab();
    server.put(snapshotOf({ id: "p1", name: "第 1 页", nodes: [imageNode("u")], edges: [] }));
    session.store.edit((pages) => changePage(pages, "p1", (page) => addNodes(page, [imageNode("mine")])));
    await advance(2_000);
    expect(session.get().save.state).toBe("conflict");
    const submitted = submit(session, "task_2", 3_000);
    await session.resolveConflict("both");
    await advance(4_000);
    await submitted;
    finish("task_2");
    await advance(5_000);
    expect(shown(session)).toEqual(["image", "image", "task:succeeded", "image", "image"]);
  });

  test("只删掉任务节点（留下两个占位）：占位不应永远转圈", async () => {
    const { server } = world;
    server.put(blank());
    const session = await openTab();
    const submitted = submit(session, "task_2", 1_500);
    await advance(200);
    const taskNodeId = session.store.page().nodes.find((node) => node.kind === "task")!.id;
    session.remove([taskNodeId]);
    await advance(2_000);
    await submitted;
    finish("task_2");
    await advance(5_000);
    expect(shown(session)).toEqual(["image", "image"]);
  });

  test("上一条的画布重新打开以后，也不应永远转圈", async () => {
    const orphan = { id: "p1", name: "第 1 页", nodes: [slotNode("s1", { taskId: "" })], edges: [] };
    world.server.put(snapshotOf(orphan));
    const session = await openTab();
    await advance(60_000);
    expect(spinning(session.store.get())).toBe(0);
  });

  test("只删掉一条“生成结果”的线：那个占位不应永远转圈", async () => {
    const { server } = world;
    server.put(blank());
    const session = await openTab();
    const submitted = submit(session, "task_2", 1_500);
    await advance(200);
    session.store.edit((pages) => changePage(pages, "p1", (page) => removeEdge(page, page.edges[0].id)));
    await advance(2_000);
    await submitted;
    finish("task_2");
    await advance(5_000);
    expect(spinning(session.store.get())).toBe(0);
  });

  test("整个删掉：要说明任务并没有停、积分照常扣", async () => {
    const { server } = world;
    server.put(blank());
    const session = await openTab();
    const submitted = submit(session, "task_2", 1_500);
    await advance(200);
    session.remove(session.store.page().nodes.map((node) => node.id));
    const notice = session.get().notice?.text ?? "";
    await advance(2_000);
    await submitted;
    expect(notice).toContain("任务还在继续");
  });

  test("提交的答复丢了（断网）：任务可能已经建好并扣费，不能只写成提交失败", async () => {
    const { server } = world;
    server.put(blank());
    const session = await openTab();
    await session.submit(run, { x: 0, y: 0 }, async () => { throw new TypeError("Failed to fetch"); }, () => undefined).catch(() => undefined);
    const node = session.store.page().nodes[0];
    const error = node.kind === "task" ? node.error : "";
    expect(/历史|可能/.test(error)).toBe(true);
  });
});

describe("提示", () => {
  test("只生成了一部分的说明，不应被随后保存冲突时的自动载入清掉（两个标签页都放好了图）", async () => {
    const { server } = world;
    add("task_1");
    server.put(snapshotOf(waitingPage()));
    const first = await openTab();
    const second = await openTab();
    second.store.rememberViewport("p1", { x: 9, y: 9, zoom: 1 });
    await advance(200);
    finish("task_1", { images: [publicImage("task_1_1")], errorMessage: "只生成了 1 / 2 张，未生成的部分不收费。" });
    await advance(1_600);
    expect([first, second].map((session) => session.get().notice?.text)).toEqual(Array(2).fill("只生成了 1 / 2 张，未生成的部分不收费。"));
    await advance(10_000);
    expect([first, second].map((session) => session.get().notice?.text)).toEqual(Array(2).fill("只生成了 1 / 2 张，未生成的部分不收费。"));
  });

  test("只生成了一部分的说明，不应被另一个任务的成功提示（几秒后自动收起）顶掉", async () => {
    const { server } = world;
    add("task_1");
    add("task_2");
    const other = { id: "p2", name: "第 2 页", nodes: [taskNode("t2", { taskId: "task_2" }), slotNode("s3", { taskId: "task_2" }), slotNode("s4", { taskId: "task_2" })], edges: [] };
    server.put(snapshotOf(waitingPage(), other));
    const session = await openTab();
    finish("task_1", { images: [publicImage("task_1_1")], errorMessage: "只生成了 1 / 2 张，未生成的部分不收费。" });
    await advance(200, 10);
    finish("task_2");
    await advance(3_000);
    expect(session.get().notice?.tone).toBe("error");
  });
});

describe("剪切、粘贴、撤销", () => {
  test("剪切一个还在等图的占位、粘贴到别处：应当接着等，或者说明不再等", async () => {
    const { server } = world;
    add("task_1");
    server.put(snapshotOf(waitingPage()));
    const session = await openTab();
    const cut = copyNodes(session.store.page(), ["s2"]);
    session.remove(["s2"]);
    session.store.edit((pages) => pasteNodes(pages, "p1", cut, { x: 500, y: 0 }).pages);
    finish("task_1");
    await advance(5_000);
    expect(shown(session)).toEqual(["task:succeeded", "image", "image"]);
  });

  test("提交后还没有编号时剪切再粘贴：粘贴出来的应当接上，或者说明不再等", async () => {
    const { server } = world;
    server.put(blank());
    const session = await openTab();
    const submitted = submit(session, "task_2", 1_500);
    await advance(200);
    const ids = session.store.page().nodes.map((node) => node.id);
    const cut = copyNodes(session.store.page(), ids);
    session.remove(ids);
    session.store.edit((pages) => pasteNodes(pages, "p1", cut, { x: 500, y: 0 }).pages);
    await advance(2_000);
    await submitted;
    finish("task_2");
    await advance(5_000);
    expect(shown(session)).toEqual(["task:succeeded", "image", "image"]);
  });

  test("撤销、重做走遍全部记录：没有一步在转圈，也没有一步任务完成却没有图", async () => {
    const { server } = world;
    server.put(blank());
    const session = await openTab();
    const move = (x: number) => session.store.edit((pages) => changePage(pages, "p1", (page) => placeNodes(page, new Map(page.nodes.map((node) => [node.id, { x: node.x + x }])))));
    const submitted = submit(session, "task_2", 500);
    move(3);
    await advance(1_000);
    await submitted;
    move(5);
    session.store.undo();
    await advance(1_000);
    session.store.redo();
    move(7);
    finish("task_2");
    await advance(3_000);
    const seen: string[] = [];
    while (session.store.undo()) seen.push(shown(session).join());
    while (session.store.redo()) seen.push(shown(session).join());
    expect(seen.filter((item) => item !== "" && item !== "task:succeeded,image,image")).toEqual([]);
  });
});

describe("跟踪", () => {
  test("一次查询卡死（既不成功也不失败）：不应从此不再查这个任务", async () => {
    const { server } = world;
    add("task_1");
    server.put(snapshotOf(waitingPage()));
    let first = true;
    const session = await openTab();
    server.before = (call) => { if (call.url.includes("task_1") && first) { first = false; return hang(); } return undefined; };
    await advance(5_000);
    finish("task_1");
    await advance(300_000, 500);
    expect(shown(session)[0]).toBe("task:succeeded");
  });

  test("崩溃以后：答复回来时不应又开始查任务", async () => {
    const { server } = world;
    server.put(blank());
    const session = await openTab();
    const submitted = submit(session, "task_2", 1_500);
    await advance(200);
    session.crash();
    await advance(10_000);
    await submitted;
    expect(server.polls().length).toBe(0);
  });

  test("两个标签页一起等同一个任务，各自放图各自保存：不重复、不冲突", async () => {
    const { server } = world;
    add("task_1");
    server.put(snapshotOf(waitingPage()));
    const first = await openTab();
    const second = await openTab();
    second.store.rememberViewport("p1", { x: 9, y: 9, zoom: 1 }); // 视角不同，内容不会逐字相同
    await advance(3_000);
    finish("task_1");
    await advance(10_000);
    for (const session of [first, second]) expect([shown(session).join(), session.get().save.state]).toEqual(["task:succeeded,image,image", "saved"]);
    expect(kinds(stored()).join()).toBe("task:succeeded,image,image");
  });

  test("断网时查询间隔逐次加长；离开后不再查；回来接着查", async () => {
    const { server } = world;
    add("task_1");
    server.put(snapshotOf(waitingPage()));
    const session = await openTab();
    server.before = () => "drop";
    await advance(40_000);
    const times = server.polls().map((call) => call.at);
    const gaps = times.slice(1).map((at, index) => Math.round((at - times[index]) / 100) / 10);
    expect(gaps.slice(0, 4)).toEqual([2.8, 5.6, 10, 10]);
    session.detach();
    const count = server.calls.length;
    await advance(60_000);
    expect(server.calls.length).toBe(count);
    server.before = () => undefined;
    finish("task_1");
    attachTo(session);
    await advance(3_000);
    expect(shown(session)).toEqual(["task:succeeded", "image", "image"]);
  });

  test("403、404 标成失败；其余状态不当成失败", async () => {
    const { server } = world;
    server.put(snapshotOf(waitingPage())); // 服务器上没有 task_1
    const session = await openTab();
    await advance(3_000);
    expect(shown(session)).toEqual(["task:failed", "slot:failed", "slot:failed"]);
    expect(new ApiError("x", 404).status).toBe(404);
    // 确认登录的是自己以后再查一次才下结论：第一次可能是用别人的身份查的。规则变了，原来只查一次
    expect(server.polls().length).toBe(2);
    await advance(60_000, 200);
    expect(server.polls().length).toBe(2); // 真的没有了，不再查
  });

  test("删掉一整页时里面还有在生成的任务：任务继续查，撤销后结果在", async () => {
    const { server } = world;
    add("task_1");
    server.put(snapshotOf({ id: "p0", name: "空", nodes: [], edges: [] }, waitingPage()));
    const session = await openTab();
    await advance(2_000);
    session.store.edit((pages) => pages.filter((page) => page.id !== "p1"));
    finish("task_1");
    await advance(3_000);
    session.store.undo();
    expect(shown(session)).toEqual(["task:succeeded", "image", "image"]);
    expect(removeNodes(waitingPage(), []).nodes.length).toBe(3);
  });
});
