import { describe, expect, test } from "bun:test";
import { emptySnapshot } from "../../components/canvas/document";
import type { CanvasPage, CanvasSnapshot } from "../../components/canvas/document";
import { addNodes, changePage, copyOfPage, dropSubmission, placeNodes, removeNodes } from "../../components/canvas/operations";
import type { RunInput } from "../../components/canvas/operations";
import { CanvasSession, openCanvas, startBlank } from "../../components/canvas/session";
import { plannedInput, selectedReferences } from "../../components/canvas/references";
import { inTime } from "../../components/canvas/in-time";
import { TaskFollower } from "../../components/canvas/task-follower";
import type { PublicTask } from "../../lib/types";
import { imageNode, publicImage, publicTask, slotNode, snapshotOf, taskNode, waitingPage } from "../fixtures/canvas";
import { createTask, loadCanvas } from "../../components/canvas/canvas-api";
import { ApiError, advance, attachTo, hang, kinds, openTab, services, sleep, turn, createWorld } from "./world";

const world = createWorld();
const shown = (session: CanvasSession) => kinds(session.store.get());
const stored = () => world.server.row().snapshot as CanvasSnapshot;
const move = (session: CanvasSession, x: number) => session.store.edit((pages) => changePage(pages, pages[0].id, (page) => placeNodes(page, new Map([["t", { x }]]))));
const generation: RunInput = { prompt: "一只猫", mode: "text_to_image", size: "auto", resolution: "auto", quality: "", quantity: 2, modelId: "m", modelName: "模型", referenceIds: [] };
const empty = () => snapshotOf({ id: "p1", name: "第 1 页", nodes: [], edges: [] });
const running = (id = "task_1") => world.server.tasks.set(id, publicTask("processing", { id, quantity: 2 }));
const finish = (id = "task_1", extra: Partial<PublicTask> = {}) =>
  world.server.tasks.set(id, publicTask("succeeded", { id, quantity: 2, images: [1, 2].map((n) => publicImage(`${id}_${n}`, { taskId: id })), ...extra }));
const accept = async () => ({ ...running().get("task_1")! });

describe("coming back to the canvas", () => {
  test("a task that finished meanwhile is placed once and saved", async () => {
    world.server.put(snapshotOf(waitingPage()));
    finish();
    const session = await openTab();
    await advance(2_000);
    expect([shown(session), kinds(stored())]).toEqual(Array(2).fill(["task:succeeded", "image", "image"]));
    expect([world.server.polls().length, session.get().flash]).toEqual([1, "生成完成，共 2 张，已放入画布。"]);
    const again = await openTab();
    await advance(5_000);
    expect([world.server.polls().length, world.server.saves().length, shown(again).length]).toEqual([1, 1, 3]);
  });

  test("a running task is followed by one poll at a time until it ends", async () => {
    world.server.put(snapshotOf(waitingPage()));
    running();
    const session = await openTab();
    await advance(100);
    move(session, 10);
    session.store.undo();
    session.store.redo();
    await advance(5_000);
    expect(session.get().tasks.map((task) => task.id)).toEqual(["task_1"]);
    const times = world.server.polls().map((call) => Math.round(call.at / 100));
    expect(times.slice(1).map((at, index) => at - times[index])).toEqual([14, 14, 14]);
    finish();
    await advance(5_000);
    expect([world.server.polls().length, session.get().tasks.length]).toEqual([5, 0]);
  });

  test("failed, stopped and missing tasks are shown as what they are", async () => {
    const outcomes: Array<[PublicTask, string[], string]> = [
      [publicTask("failed", { errorMessage: "上游拒绝" }), ["task:failed", "slot:failed", "slot:failed"], "上游拒绝"],
      [publicTask("failed", { progressStage: "canceled", errorMessage: "用户已停止生成" }), ["task:canceled"], "用户已停止生成"],
    ];
    for (const [task, expected, text] of outcomes) {
      world.server.put(snapshotOf(waitingPage()));
      world.server.tasks.set("task_1", task);
      const session = await openTab();
      await advance(2_000);
      expect([shown(session), kinds(stored())]).toEqual([expected, expected]);
      expect(session.get().notice?.text ?? session.get().flash).toBe(text);
    }
  });

  test("a network problem is not a failure, and signing out does not call the shell", async () => {
    world.server.put(snapshotOf(waitingPage()));
    finish();
    let told = 0;
    world.server.before = () => (world.server.polls().length > 0 ? "drop" : undefined);
    const session = await openTab({ refreshAccount: () => { told += 1; } });
    await advance(4_000);
    expect([session.get().trouble, shown(session)[0]]).toEqual([true, "task:running"]);
    world.server.before = () => undefined;
    world.server.user = null;
    await advance(12_000);
    expect([session.get().signedOut, told, shown(session)[0]]).toEqual([true, 0, "task:running"]);
    world.server.user = "u1";
    await advance(12_000);
    expect([session.get().signedOut, session.get().trouble, shown(session)[0]]).toEqual([false, false, "task:succeeded"]);
  });

  test("deleted images and partial results keep their explanation", async () => {
    world.server.put(snapshotOf(waitingPage()));
    finish("task_1", { images: [] });
    const first = await openTab();
    await advance(5_000);
    expect(first.get().notice).toEqual({ tone: "error", text: "任务已完成，但图片已从历史记录里删除。" });
    first.close();
    world.server.put(snapshotOf(waitingPage()));
    finish("task_1", { images: [publicImage("i1")], errorMessage: "只生成了 1 张" });
    const second = await openTab();
    await advance(5_000);
    second.say("Prompt 已复制。");
    expect(second.get().notice).toEqual({ tone: "error", text: "只生成了 1 张" });
    expect(shown(second)).toEqual(["task:succeeded", "image", "slot:failed"]);
  });

  test("a submission that never got its number is marked, without touching the server", async () => {
    world.server.put(snapshotOf({ ...waitingPage(), nodes: [taskNode("t", { taskId: "submit_x" }), slotNode("s1", { taskId: "submit_x" })], edges: [] }));
    const session = await openTab();
    await advance(10_000);
    expect(shown(session)).toEqual(["task:failed", "slot:failed"]);
    expect(session.store.page().nodes[0]).toMatchObject({ unsure: true });
    expect([world.server.polls().length, world.server.saves().length]).toEqual([0, 0]);
  });

  test("leaving stops all task requests, also those on their way", async () => {
    world.server.put(snapshotOf(waitingPage()));
    finish();
    world.server.before = async (call) => { if (call.url.includes("task_1")) await sleep(500); };
    const session = await openTab();
    await advance(200);
    session.detach();
    await advance(30_000);
    expect([world.server.polls().length, shown(session)[0]]).toEqual([1, "task:running"]);
  });
});

describe("generating", () => {
  test("the task number is saved at once, and the canvas survives leaving before the answer", async () => {
    world.server.put(empty());
    const session = await openTab();
    const submitted = session.submit(generation, { x: 0, y: 0 }, async () => { await sleep(3_000); return accept(); }, () => undefined);
    await advance(100);
    session.detach();
    expect(session.unfinished).toBe(true);
    await advance(3_000, 10);
    await submitted;
    await advance(50, 10);
    expect([world.server.polls().length, session.unfinished]).toEqual([0, false]);
    expect(stored().pages[0].nodes.map((node) => "taskId" in node && node.taskId)).toEqual(["task_1", "task_1", "task_1"]);
  });

  test("a refused submission is marked on the canvas and reported to the button", async () => {
    world.server.put(empty());
    const session = await openTab();
    const refused = await session.submit(generation, { x: 0, y: 0 }, () => Promise.reject(new ApiError("当前模型已下线", 400)), () => undefined).catch((caught: Error) => caught.message);
    await advance(1_000);
    expect([refused, kinds(stored())]).toEqual(["当前模型已下线", ["task:failed", "slot:failed", "slot:failed"]]);
    expect("unsure" in stored().pages[0].nodes[0]).toBe(false);
  });

  test("no answer, or a gateway error: may have been charged, so the node says so and asks before running again", async () => {
    world.server.put(empty());
    const session = await openTab();
    for (const problem of [new TypeError("Failed to fetch"), new ApiError("请求失败：502", 502)]) {
      const message = await session.submit(generation, { x: 0, y: 0 }, () => Promise.reject(problem), () => undefined).catch((caught: Error) => caught.message);
      expect(message).toContain("可能已经提交并扣费");
      const node = session.store.page().nodes.filter((item) => item.kind === "task").at(-1);
      expect(node).toMatchObject({ status: "failed", unsure: true });
    }
  });

  test("signed out while submitting: the shell is not told, so the canvas stays", async () => {
    world.server.put(empty());
    let told = 0;
    const session = await openTab({ refreshAccount: () => { told += 1; } });
    await session.submit(generation, { x: 0, y: 0 }, () => Promise.reject(new ApiError("请先登录", 401)), () => undefined).catch(() => undefined);
    expect(told).toBe(0);
  });

  test("stopping a task that already finished still places its images, once", async () => {
    for (const cancelFirst of [true, false]) {
      world.server.put(snapshotOf(waitingPage()));
      running();
      world.server.before = undefined as never;
      world.server.before = () => undefined;
      const session = await openTab();
      await advance(1_300);
      finish();
      world.server.after = async (call) => { await sleep(call.url.endsWith("/cancel") === cancelFirst ? 100 : 900); };
      const stopping = session.stopTask("task_1");
      await advance(3_000);
      await stopping;
      expect(shown(session)).toEqual(["task:succeeded", "image", "image"]);
      expect(session.get().flash).toBe(cancelFirst ? "任务在停止前已经完成，图片已放入画布。" : "生成完成，共 2 张，已放入画布。");
      session.close();
      world.server.after = () => undefined;
    }
  });

  test("deleting a place that is still waiting says so and offers to stop the task", async () => {
    world.server.put(snapshotOf(waitingPage()));
    running();
    const session = await openTab();
    await advance(100);
    session.remove(["s1"]);
    const { notice } = session.get();
    expect(notice?.stopTaskId).toBe("task_1");
    for (const part of ["任务还在继续", "积分照常扣除", "历史素材"]) {
      expect(notice?.text).toContain(part);
    }
    await session.stopTask("task_1");
    expect([shown(session), session.get().notice, session.get().flash]).toEqual([["task:canceled"], null, "用户已停止生成"]);
  });

  test("deleting a whole page, or before the answer: also says so, and can still be stopped", async () => {
    world.server.put(empty());
    const session = await openTab();
    session.store.edit((pages) => [...pages, { id: "p2", name: "第 2 页", nodes: [], edges: [] }]);
    const submitted = session.submit(generation, { x: 0, y: 0 }, async () => { await sleep(1_000); return accept(); }, () => undefined);
    await advance(100);
    session.removePage("p1");
    const { notice } = session.get();
    expect(notice?.text).toContain("积分照常扣除");
    await session.stopTask(notice!.stopTaskId!);
    await advance(2_000);
    await submitted;
    expect(world.server.tasks.get("task_1")).toMatchObject({ progressStage: "canceled" });
  });
});

describe("the canvas was changed elsewhere", () => {
  const elsewhere = (change: (page: ReturnType<typeof waitingPage>) => ReturnType<typeof waitingPage>) => world.server.put(snapshotOf(change(waitingPage())));

  test("only results here: takes the newer canvas and places the images there", async () => {
    world.server.put(snapshotOf(waitingPage()));
    running();
    const session = await openTab();
    session.store.rememberViewport("p1", { x: 7, y: 7, zoom: 2 });
    await advance(1_000);
    elsewhere((page) => addNodes(page, [imageNode("u")]));
    finish();
    await advance(10_000);
    for (const pages of [shown(session), kinds(stored())]) expect(pages).toEqual(["task:succeeded", "image", "image", "image"]);
    expect([session.get().save.state, session.store.viewport("p1")]).toEqual(["saved", { x: 7, y: 7, zoom: 2 }]);
  });

  test("a task started on this page is missing there: asks, although nothing else was changed", async () => {
    world.server.put(empty());
    const session = await openTab();
    await session.submit(generation, { x: 0, y: 0 }, accept, () => undefined);
    await advance(1_000);
    world.server.put(empty()); // 别处把它删掉了
    finish();
    await advance(5_000);
    expect([session.get().save.state, shown(session)]).toEqual(["conflict", ["task:succeeded", "image", "image"]]);
  });

  test("somebody else's task ended here, but the newer canvas has no place for its images: asks", async () => {
    world.server.put(snapshotOf(waitingPage()));
    running();
    const session = await openTab();
    await advance(1_000);
    world.server.put(empty());
    finish();
    await advance(5_000);
    expect([session.get().save.state, shown(session)[0]]).toEqual(["conflict", "task:succeeded"]);
  });

  test("a task started here long ago was removed there: asks when another task ends", async () => {
    world.server.put(snapshotOf(waitingPage("p2")));
    running();
    const session = await openTab();
    await session.submit(generation, { x: 0, y: 900 }, async () => ({ ...running("task_own").get("task_own")! }), () => undefined);
    finish("task_own");
    await advance(5_000);
    expect(session.get().save.state).toBe("saved");
    world.server.put(snapshotOf(waitingPage("p2")));
    finish();
    await advance(5_000);
    expect(session.get().save.state).toBe("conflict");
  });

  test("an edit that has been saved no longer counts as a change", async () => {
    world.server.put(snapshotOf(waitingPage()));
    running();
    const session = await openTab();
    move(session, 70);
    await advance(2_000);
    elsewhere((page) => addNodes(placeNodes(page, new Map([["t", { x: 70 }]])), [imageNode("u")]));
    finish();
    await advance(8_000);
    expect([session.get().save.state, shown(session).length]).toEqual(["saved", 4]);
  });

  const conflict = async (): Promise<CanvasSession> => {
    world.server.put(snapshotOf(waitingPage()));
    running();
    const session = await openTab();
    elsewhere((page) => addNodes(page, [imageNode("u")]));
    move(session, 70);
    await advance(2_000);
    expect(session.get().save.state).toBe("conflict");
    return session;
  };

  test("the user's own edits: asks, and keeps both when told so", async () => {
    const session = await conflict();
    await session.resolveConflict("both");
    await advance(1_000);
    expect(stored().pages.map((page) => [page.name, page.nodes.length])).toEqual([["第 1 页", 4], ["第 1 页（这里的副本）", 3]]);
    expect([session.store.page().nodes[0].x, session.get().save.state]).toEqual([70, "saved"]);
  });

  test("takes the newer one, or saves this one on top of it", async () => {
    const latest = await conflict();
    await latest.resolveConflict("latest");
    expect([shown(latest).length, latest.unsaved]).toEqual([4, false]);
    latest.close();
    const mine = await conflict();
    await mine.resolveConflict("mine");
    await advance(1_000);
    expect([kinds(stored()).length, stored().pages[0].nodes[0].x]).toEqual([3, 70]);
  });

  test("keeping both again after another save elsewhere does not add a second copy", async () => {
    const session = await conflict();
    let again = true;
    world.server.before = (call) => {
      if (call.method === "PUT" && again) { again = false; elsewhere((page) => addNodes(page, [imageNode("u"), imageNode("v")])); }
    };
    await session.resolveConflict("both");
    await advance(1_000);
    expect(session.get().save.state).toBe("conflict");
    await session.resolveConflict("both");
    await advance(1_000);
    expect(stored().pages.map((page) => [page.name, page.nodes.length])).toEqual([["第 1 页", 5], ["第 1 页（这里的副本）", 3]]);
    expect([session.get().save.state, session.store.page().name]).toEqual(["saved", "第 1 页（这里的副本）"]);
  });

  test("keeping both keeps images that arrived here, even though the user changed nothing", async () => {
    world.server.put(snapshotOf(waitingPage()));
    running();
    const session = await openTab();
    await advance(1_000);
    world.server.put(empty());
    finish();
    await advance(5_000);
    expect(session.get().save.state).toBe("conflict");
    await session.resolveConflict("both");
    await advance(1_000);
    expect([session.get().save.state, stored().pages.length, stored().pages.flatMap((page) => page.nodes).filter((node) => node.kind === "image").length]).toEqual(["saved", 2, 2]);
  });

  test("keeping both takes only the pages changed here", async () => {
    const other = { ...waitingPage("p2"), name: "第 2 页", nodes: [], edges: [] };
    world.server.put(snapshotOf(waitingPage(), other));
    running();
    const session = await openTab();
    world.server.put(snapshotOf(waitingPage(), { ...other, name: "别处改了名" }));
    move(session, 70);
    session.store.edit((pages) => [...pages, { id: "p3", name: "这里新加的", nodes: [], edges: [] }]);
    await advance(2_000);
    await session.resolveConflict("both");
    await advance(1_000);
    expect(stored().pages.map((page) => page.name)).toEqual(["第 1 页", "别处改了名", "第 1 页（这里的副本）", "这里新加的"]);
  });

  test("saved elsewhere again while choosing: back to the question", async () => {
    for (const choice of ["mine", "both"] as const) {
      const session = await conflict();
      let version: string | null = null;
      world.server.after = (call) => {
        if (call.method === "GET" && call.url === "/api/canvas-project" && !version) version = elsewhere((page) => addNodes(page, [imageNode("again")])).version;
      };
      await session.resolveConflict(choice);
      await advance(1_000);
      expect([session.get().save.state, world.server.row().version]).toEqual(["conflict", version]);
      session.close();
      world.server.after = () => undefined;
    }
  });

  test("too many pages, or a newer format: says why and changes nothing", async () => {
    const session = await conflict();
    const full = world.server.put(snapshotOf(...Array.from({ length: 40 }, (_, index) => ({ ...waitingPage(`p${index + 1}`), nodes: [], edges: [] }))));
    await session.resolveConflict("both");
    expect(session.get().notice?.text).toContain("40 页");
    const newer = world.server.put({ pages: [] }, 2);
    await session.resolveConflict("mine");
    expect(session.get().notice?.text).toContain("刷新页面");
    expect([session.get().save.state, world.server.row().version, full.version !== newer.version]).toEqual(["conflict", newer.version, true]);
  });

  test("the newer canvas has parts this page cannot read: taking it does not save until the user agrees", async () => {
    const session = await conflict();
    const page = waitingPage();
    world.server.put({ pages: [{ ...page, nodes: [...page.nodes, { id: "v", kind: "video" }] }], pageId: "p1", viewports: {} });
    await session.resolveConflict("both");
    expect(session.get().notice?.text).toContain("看不懂");
    await session.resolveConflict("latest");
    move(session, 5);
    await advance(5_000);
    expect([session.get().save.state, stored().pages[0].nodes.length]).toEqual(["held", 4]);
  });
});

describe("references for the next generation", () => {
  const references = (session: CanvasSession) => { const { fresh, selection } = session.store.get(); return selectedReferences(session.store.page(), selection, fresh).map((item) => item.imageId); };

  test("submitting keeps the chosen images, and results never become references by themselves", async () => {
    world.server.put(snapshotOf({ id: "p1", name: "第 1 页", nodes: [imageNode("a")], edges: [] }));
    const session = await openTab();
    session.store.select(["a"]);
    await session.submit({ ...generation, referenceIds: ["a"] }, { x: 0, y: 0 }, accept, () => undefined);
    expect(references(session)).toEqual(["img_a"]);
    finish();
    await advance(3_000);
    expect([references(session), [...session.store.get().selection]]).toEqual([["img_a"], ["a"]]);
  });

  test("what the panel shows is what gets submitted, for every model, mode and number of images", () => {
    const nodes = ["a", "b", "c", "d", "e"].map((id, index) => ({ ...imageNode(id), x: index * 400 }));
    const page: CanvasPage = { id: "p1", name: "第 1 页", nodes, edges: [] };
    for (const capabilities of [null, { imageEdit: false, maxReferenceImages: 0 }, { imageEdit: true, maxReferenceImages: 1 }, { imageEdit: true, maxReferenceImages: 3 }, { imageEdit: true, maxReferenceImages: 10 }]) {
      const limit = capabilities ? Math.min(4, capabilities.maxReferenceImages) : 4;
      for (const mode of ["text_to_image", "image_to_image"] as const) {
        for (let count = 0; count <= nodes.length; count += 1) {
          const shown = plannedInput(capabilities, mode, selectedReferences(page, new Set(nodes.slice(0, count).map((node) => node.id))));
          const sent = plannedInput(capabilities, shown.mode, shown.used); // 提交时再算一次，结果不能变
          expect(sent).toEqual(shown);
          expect(shown.used.length).toBe(Math.min(count, limit));
          expect(shown.mode).toBe(limit === 0 ? "text_to_image" : count > 0 ? "image_to_image" : mode); // 停在图生图而没有图时不会变成文生图
        }
      }
    }
  });

  test("selecting a place or a running task does not turn into references when the images arrive, until it is selected again", async () => {
    world.server.put(empty());
    const session = await openTab();
    await session.submit(generation, { x: 0, y: 0 }, accept, () => undefined);
    const ids = session.store.page().nodes.map((node) => node.id);
    session.store.select(ids);
    finish();
    await advance(3_000);
    expect([references(session), session.store.get().selection.size]).toEqual([[], 3]);
    session.store.select(ids);
    expect(references(session)).toEqual(["task_1_1", "task_1_2"]);
    session.store.select([ids[0]]);
    expect(references(session).length).toBe(2);
  });
});

test("an upload that ends after leaving is still placed and saved", async () => {
  world.server.put(empty());
  const session = await openTab();
  const uploaded = session.track((async () => { await sleep(3_000); session.store.edit((pages) => changePage(pages, "p1", (page) => addNodes(page, [imageNode("up")]))); })());
  session.detach();
  expect(session.unfinished).toBe(true);
  await advance(3_000);
  await uploaded;
  await advance(2_000);
  expect([kinds(stored()), session.unfinished]).toEqual([["image"], false]);
});

test("cutting something that is still being generated says so, and offers to stop it", async () => {
  world.server.put(empty());
  const session = await openTab();
  await session.submit(generation, { x: 0, y: 0 }, accept, () => undefined);
  session.cut(session.store.page().nodes.map((node) => node.id));
  expect(session.get().notice?.stopTaskId).toBe("task_1");
  expect(session.get().notice?.text).toContain("粘贴后会接着等图");
  expect(session.get().notice?.text).toContain("积分照常扣除");
});

test("a stop request without an answer is explained in Chinese", async () => {
  world.server.put(snapshotOf(waitingPage()));
  running();
  const session = await openTab();
  world.server.before = (call) => (call.url.endsWith("/cancel") ? "drop" : undefined);
  await advance(200);
  await session.stopTask("task_1");
  expect(session.get().notice?.text).toBe("没有收到停止的答复，任务可能还在继续。请检查网络，再点一次停止。");
  expect([session.get().tasks.length, shown(session)[0]]).toEqual([1, "task:running"]); // 没有当作已经停了
  world.server.before = () => undefined;
  finish();
  await advance(3_000);
  expect(shown(session)).toEqual(["task:succeeded", "image", "image"]);
});

describe("somebody else signed in in this browser", () => {
  test("tasks that are suddenly out of reach are not marked as failed; everything resumes with the old account", async () => {
    world.server.put(snapshotOf(waitingPage()));
    running();
    const session = await openTab();
    await advance(500);
    world.server.user = "u2";
    world.server.before = (call) => (call.url.includes("task_1") && world.server.user === "u2" ? new Response(JSON.stringify({ error: "无权访问该任务" }), { status: 403 }) : undefined);
    await advance(20_000);
    expect([session.get().save.state, shown(session)[0], world.server.saves().length]).toEqual(["otherAccount", "task:running", 0]);
    expect(world.server.polls().length).toBe(2);
    world.server.user = "u1";
    finish();
    session.checkAccount("u1");
    await advance(3_000);
    expect([shown(session)[0], session.get().save.state, kinds(stored())[0]]).toEqual(["task:succeeded", "saved", "task:succeeded"]);
  });

  test("a generation that was charged to the other account is not followed here", async () => {
    world.server.put(empty());
    const session = await openTab();
    const message = await session.submit(generation, { x: 0, y: 0 }, async () => publicTask("queued", { userId: "u2" }), () => undefined).catch((caught: Error) => caught.message);
    expect(message).toContain("账号已经换了");
    await advance(10_000);
    expect([session.get().save.state, world.server.polls().length, world.server.saves().length]).toEqual(["otherAccount", 0, 0]);
  });

  test("the page notices the change itself", async () => {
    world.server.put(empty());
    const session = await openTab();
    session.checkAccount("u1");
    session.checkAccount(undefined); // 还没读到，或已退出
    expect(session.get().save.state).toBe("saved");
    session.checkAccount("u2");
    expect([session.get().save.state, session.leftover()]).toEqual(["otherAccount", null]);
  });
});

test("undoing a generation that is still running says that the task goes on", async () => {
  world.server.put(empty());
  const session = await openTab();
  await session.submit(generation, { x: 0, y: 0 }, accept, () => undefined);
  session.undo();
  expect([shown(session), session.get().notice?.stopTaskId]).toEqual([[], "task_1"]);
  expect(session.get().notice?.text).toContain("积分照常扣除");
  session.redo();
  finish();
  await advance(3_000);
  expect(shown(session)).toEqual(["task:succeeded", "image", "image"]);
});

test("closing for good: nothing is sent any more, also not when a submission is answered late", async () => {
  world.server.put(empty());
  const session = await openTab();
  const submitted = session.submit(generation, { x: 0, y: 0 }, async () => { await sleep(500); return accept(); }, () => undefined);
  session.close();
  const count = world.server.calls.length;
  await advance(20_000);
  await submitted;
  attachTo(session);
  session.retrySave();
  await advance(20_000);
  expect([world.server.calls.length, session.unfinished, session.leftover()]).toEqual([count, false, null]);
});

test("a task that is waited for again after it ended is asked at the normal pace", async () => {
  const asked: number[] = [];
  const follower = new TaskFollower({
    fetchTask: async (id) => { asked.push(Math.round(performance.now() / 100)); return publicTask("succeeded", { id }); },
    onTask: () => follower.follow(["task_1"]), // 画布上一直有等它的节点
    isGone: async () => true, onGone: () => undefined, onTrouble: () => undefined, onSignedOut: () => undefined,
  });
  follower.follow(["task_1"]);
  await advance(6_000);
  follower.stop();
  expect(asked.slice(1).map((at, index) => at - asked[index])).toEqual([14, 14, 14, 14]);
});

describe("after the canvas was closed or crashed", () => {
  const endings: Array<[string, (session: CanvasSession) => void]> = [["close", (session) => session.close()], ["crash", (session) => session.crash()]];

  test("a late answer to “whose canvas is this” changes nothing", async () => {
    for (const [asking, [, end]] of [500, 3_000].flatMap((wait) => endings.map((ending) => [wait, ending] as const))) { // 第一次问的途中、第二次问的途中
      world.server.put(snapshotOf(waitingPage())); // task_1 不存在，查询 404
      world.server.before = async (call) => { if (call.url === "/api/canvas-project") await sleep(1_000); };
      const opening = openTab();
      await advance(1_100);
      const session = await opening;
      await advance(asking);
      expect(world.server.polls().length).toBe(asking === 500 ? 1 : 2);
      world.server.calls.length = 0;
      end(session);
      const calls = world.server.calls.length;
      await advance(60_000, 200);
      expect([shown(session)[0], session.get().notice, world.server.calls.length]).toEqual(["task:running", null, calls]);
      world.server.before = () => undefined;
    }
  });

  test("a choice about a conflict that is still being worked out is dropped", async () => {
    for (const choice of ["latest", "mine", "both"] as const) {
      world.server.put(empty());
      const session = await openTab();
      session.store.edit((pages) => changePage(pages, "p1", (page) => addNodes(page, [imageNode("mine")])));
      world.server.put(snapshotOf({ id: "p1", name: "第 1 页", nodes: [imageNode("theirs")], edges: [] }));
      await advance(2_000);
      expect(session.get().save.state).toBe("conflict");
      const before = world.server.row().version;
      world.server.before = async () => { await sleep(1_000); };
      const choosing = session.resolveConflict(choice);
      await advance(500);
      session.crash();
      await advance(10_000);
      await choosing;
      expect([choice, shown(session), session.store.page().nodes[0].id, world.server.row().version === before]).toEqual([choice, ["image"], "mine", true]);
      world.server.before = () => undefined;
    }
  });

  test("nothing can be generated any more, and the reason is given", async () => {
    world.server.put(empty());
    const session = await openTab();
    expect(session.refusal).toBeNull();
    session.crash();
    expect(session.refusal).toContain("重新打开画布");
    let sent = 0;
    const message = await session.submit(generation, { x: 0, y: 0 }, async () => { sent += 1; return publicTask("queued"); }, () => undefined).catch((caught: Error) => caught.message);
    expect([sent, message, shown(session)]).toEqual([0, session.refusal, []]);
  });

  test("a page that is too old to save does not generate either", async () => {
    world.server.put(empty());
    const session = await openTab();
    world.server.before = (call) => (call.method === "PUT" ? new Response(JSON.stringify({ error: "画布已经升级" }), { status: 428 }) : undefined);
    session.store.edit((pages) => changePage(pages, "p1", (page) => addNodes(page, [imageNode("a")])));
    await advance(2_000);
    expect([session.get().save.state, session.refusal === null]).toEqual(["stopped", false]);
  });

  test("starting over builds on the version that was read when it opened", async () => {
    world.server.put(empty());
    const session = await openTab();
    session.crash();
    const seen = world.server.row().version;
    world.server.put(snapshotOf({ id: "p1", name: "第 1 页", nodes: [imageNode("theirs")], edges: [] }));
    const blank = startBlank({ session }, services());
    expect([blank.version, blank.ownerId, shown(blank)]).toEqual([seen, "u1", []]);
    attachTo(blank);
    blank.store.edit((pages) => changePage(pages, pages[0].id, (page) => addNodes(page, [imageNode("a")])));
    await advance(2_000);
    expect([blank.get().save.state, stored().pages[0].nodes[0].id]).toEqual(["conflict", "theirs"]);
    await blank.resolveConflict("both");
    await advance(1_000);
    expect(stored().pages.map((page) => page.nodes.map((node) => node.id))).toEqual([["theirs"], ["a"]]);
  });

  test("giving up an old canvas with nothing newer elsewhere just works", async () => {
    world.server.put({ document: {} }, null);
    const session = startBlank(openCanvas(await loadCanvas(), services()), services());
    attachTo(session);
    await advance(5_000);
    expect(world.server.row().format).toBeNull(); // 改动之前不盖掉
    session.store.edit((pages) => changePage(pages, pages[0].id, (page) => addNodes(page, [imageNode("a")])));
    await advance(2_000);
    expect([session.get().save.state, stored().pages[0].nodes[0].id]).toEqual(["saved", "a"]);
  });
});

describe("another account is signed in", () => {
  test("no task is asked for, whatever happens on the canvas", async () => {
    world.server.put(snapshotOf(waitingPage()));
    running();
    const session = await openTab();
    await advance(1_000);
    session.checkAccount("u2");
    const polls = world.server.polls().length;
    move(session, 5);
    session.undo();
    session.redo();
    session.detach();
    attachTo(session);
    await advance(30_000);
    expect([world.server.polls().length - polls, session.get().save.state]).toEqual([0, "otherAccount"]);
    session.checkAccount("u1");
    finish();
    await advance(3_000);
    expect([shown(session)[0], session.get().save.state]).toEqual(["task:succeeded", "saved"]);
  });

  test("generating is refused with the reason; after switching back it works", async () => {
    world.server.put(empty());
    const session = await openTab();
    session.checkAccount("u2");
    expect(session.refusal).toContain("账号已经换了");
    session.checkAccount("u1");
    expect(session.refusal).toBeNull();
    await session.submit(generation, { x: 0, y: 0 }, accept, () => undefined);
    expect(shown(session)[0]).toBe("task:running");
  });
});

describe("more about a canvas that changed elsewhere", () => {
  test("parts that cannot be read are never taken without asking", async () => {
    world.server.put(snapshotOf(waitingPage()));
    running();
    const session = await openTab();
    await advance(1_000);
    world.server.put({ ...snapshotOf(waitingPage()), pages: [{ ...waitingPage(), nodes: [...waitingPage().nodes, { id: "v", kind: "video", x: 0, y: 0, width: 9, height: 9 }] }] });
    finish();
    await advance(5_000);
    expect([session.get().save.state, shown(session).length]).toEqual(["conflict", 3]);
  });

  test("a page that is the same on both sides is not copied", async () => {
    const second = { id: "p2", name: "第 2 页", nodes: [], edges: [] };
    world.server.put(snapshotOf(waitingPage(), second));
    running();
    const session = await openTab();
    const same = { ...second, name: "两边都改成这个名字" };
    world.server.put(snapshotOf(waitingPage(), same));
    move(session, 70);
    session.store.edit((pages) => changePage(pages, "p2", () => same));
    await advance(2_000);
    await session.resolveConflict("both");
    await advance(1_000);
    expect(stored().pages.map((page) => page.name)).toEqual(["第 1 页", same.name, "第 1 页（这里的副本）"]);
  });

  test("a task that ends while a save is on its way belongs to what is being saved", async () => {
    world.server.put(snapshotOf(waitingPage()));
    running();
    const session = await openTab();
    world.server.before = async (call) => { if (call.method === "PUT") await sleep(3_000); };
    world.server.after = (call) => {
      if (call.method === "PUT" && call.status === 200) { // 刚存好，别处就接着又存了一次
        world.server.after = () => undefined;
        world.server.put(snapshotOf(addNodes(placeNodes(waitingPage(), new Map([["t", { x: 70 }]])), [imageNode("u")])));
      }
    };
    move(session, 70);
    await advance(1_500);
    finish();
    await advance(20_000);
    expect([session.get().save.state, shown(session)]).toEqual(["saved", ["task:succeeded", "image", "image", "image"]]); // 用户的改动已经存过，不用问
  });

  test("a submission without an answer keeps its page, also after a second round", async () => {
    world.server.put(empty());
    const session = await openTab();
    const submitted = session.submit(generation, { x: 0, y: 0 }, async () => { await sleep(20_000); return { ...running("task_9").get("task_9")! }; }, () => undefined);
    await advance(1_500);
    world.server.put(empty());
    session.store.edit((pages) => [...pages, { id: "p2", name: "新的一页", nodes: [], edges: [] }]);
    await advance(3_000);
    let again = true;
    world.server.before = (call) => { if (call.method === "PUT" && again) { again = false; world.server.put(empty()); } };
    await session.resolveConflict("both");
    await advance(2_000);
    expect(session.get().save.state).toBe("conflict");
    await session.resolveConflict("both");
    await advance(20_000);
    await submitted;
    finish("task_9");
    await advance(5_000);
    expect(kinds(stored()).filter((kind) => kind === "image").length).toBe(2);
  });
});

describe("notices", () => {
  test("redoing a deletion says that the task goes on", async () => {
    world.server.put(snapshotOf(waitingPage()));
    running();
    const session = await openTab();
    session.remove(["s1"]);
    session.undo();
    session.notify(null);
    session.redo();
    expect([session.get().notice?.stopTaskId, session.get().notice?.text.includes("积分照常扣除")]).toEqual(["task_1", true]);
  });

  test("the stop button in a notice follows the answer to the submission", async () => {
    world.server.put(empty());
    const session = await openTab();
    const submitted = session.submit(generation, { x: 0, y: 0 }, async () => { await sleep(1_000); return accept(); }, () => undefined);
    session.remove(session.store.page().nodes.map((node) => node.id));
    expect(session.get().notice?.stopTaskId?.startsWith("submit_")).toBe(true);
    await advance(1_500);
    await submitted;
    expect(session.get().notice?.stopTaskId).toBe("task_1");
  });

  test("a submission that fails takes back “the task goes on” and “will stop”", async () => {
    for (const [problem, text] of [[new ApiError("积分不足", 402), "这次没有提交成功，不用停止了：积分不足"], [new TypeError("Failed to fetch"), "没法停止。任务可能已经提交并扣费"]] as const) {
      for (const stop of [false, true]) {
        world.server.put(empty());
        const session = await openTab();
        const submitted = session.submit(generation, { x: 0, y: 0 }, async () => { await sleep(1_000); throw problem; }, () => undefined).catch(() => undefined);
        session.remove(session.store.page().nodes.map((node) => node.id));
        if (stop) await session.stopTask(session.get().notice!.stopTaskId!);
        await advance(2_000);
        await submitted;
        expect(session.get().notice?.text).toContain(text);
        expect(session.get().notice?.stopTaskId).toBe(undefined);
      }
    }
  });

  test("an image without a place is mentioned, also when only some were generated", async () => {
    const outcomes: Array<[string[], Partial<PublicTask>, string]> = [
      [["s1"], {}, "生成完成，共 2 张。画布上放了 1 张，其余的在左侧“历史素材”里。"],
      [["s1", "s2"], {}, "生成完成，共 2 张。画布上的位置已经删掉，图片在左侧“历史素材”里。"],
      [["s1"], { images: [publicImage("task_1_1")], errorMessage: "只生成了 1 / 2 张。" }, "只生成了 1 / 2 张。"], // 放进留下的位置
      [["s1", "s2"], { images: [publicImage("task_1_1")], errorMessage: "只生成了 1 / 2 张。" }, "只生成了 1 / 2 张。画布上的位置已经删掉，图片在左侧“历史素材”里。"],
      [["s2"], { images: [publicImage("task_1_1")], errorMessage: "只生成了 1 / 2 张。" }, "只生成了 1 / 2 张。"],
    ];
    for (const [removed, extra, text] of outcomes) {
      world.server.put(snapshotOf(removeNodes(waitingPage(), removed)));
      running();
      const session = await openTab();
      finish("task_1", extra);
      await advance(3_000);
      expect(session.get().notice?.text).toBe(text);
      session.close();
    }
  });
});

test("a submission that is never answered ends as possibly paid, and the shell is not told", async () => {
  world.server.put(empty());
  let told = 0;
  const session = await openTab({ refreshAccount: () => { told += 1; } });
  const message = session.submit(generation, { x: 0, y: 0 }, () => hang(), () => undefined).catch((caught: Error) => caught.message);
  await advance(59_000, 200);
  expect(shown(session)[0]).toBe("task:running");
  await advance(2_000);
  expect(await message).toContain("可能已经提交并扣费");
  expect([shown(session), session.store.page().nodes[0], told]).toMatchObject([["task:failed", "slot:failed", "slot:failed"], { unsure: true }, 0]);
});

test("stuck means: changes that will not be saved by themselves", async () => {
  world.server.put(empty());
  const session = await openTab();
  const add = (id: string) => session.store.edit((pages) => changePage(pages, "p1", (page) => addNodes(page, [imageNode(id)])));
  add("a");
  expect([session.unsaved, session.stuck]).toEqual([true, false]);
  world.server.user = null;
  await advance(2_000);
  expect([session.get().save.state, session.stuck]).toEqual(["signedOut", true]);
  world.server.user = "u1";
  session.retrySave();
  await advance(1_000);
  expect([session.unsaved, session.stuck]).toEqual([false, false]);
});

test("many tasks are asked for one after another, not all at once", async () => {
  const asked: number[] = [];
  const from = performance.now();
  const follower = new TaskFollower({
    fetchTask: async (id) => { asked.push(Math.round((performance.now() - from) / 50) * 50); return publicTask("processing", { id }); },
    onTask: () => undefined, isGone: async () => true, onGone: () => undefined, onTrouble: () => undefined, onSignedOut: () => undefined,
  });
  follower.follow(["a", "b", "c", "d"]);
  await turn();
  await advance(1_000);
  follower.stop();
  expect(asked.slice(1).map((at, index) => at - asked[index])).toEqual([150, 150, 150]);
});

test("a request that takes too long is given up and interrupted, others are left alone", async () => {
  const signals: AbortSignal[] = [];
  const outcome = inTime(5_000, (signal) => { signals.push(signal); return hang(); }).catch((caught: Error) => caught.message);
  const quick = inTime(5_000, async (signal) => { signals.push(signal); return "好"; });
  await advance(4_900);
  expect(signals.map((signal) => signal.aborted)).toEqual([false, false]);
  await advance(200);
  expect([await outcome, await quick, ...signals.map((signal) => signal.aborted)]).toEqual(["等待超时", "好", true, false]);
});

describe("coming back after signing in again", () => {
  test("with nothing to save: tasks are asked for at once and the notice goes away", async () => {
    world.server.put(snapshotOf(waitingPage()));
    running();
    const session = await openTab();
    await advance(1_000);
    world.server.user = null;
    await advance(60_000);
    expect([session.get().signedOut, session.get().save.state]).toEqual([true, "saved"]);
    world.server.user = "u1";
    const polls = world.server.polls().length;
    session.retrySave();
    await advance(100);
    expect([session.get().signedOut, session.get().trouble, world.server.polls().length - polls]).toEqual([false, false, 1]);
    finish();
    await advance(1_600); // 恢复成平常的间隔
    expect(shown(session)[0]).toBe("task:succeeded");
  });

  test("still signed out: asked once more, then it waits longer again", async () => {
    world.server.put(snapshotOf(waitingPage()));
    running();
    const session = await openTab();
    world.server.user = null;
    await advance(60_000);
    const polls = world.server.polls().length;
    session.retrySave();
    await advance(1_000);
    expect([session.get().signedOut, world.server.polls().length - polls]).toEqual([true, 1]);
    await advance(3_000);
    expect(world.server.polls().length - polls).toBe(2); // 间隔从头算起
    await advance(20_000);
    expect(world.server.polls().length - polls).toBeLessThan(6);
  });

  test("a question on its way is not asked again, and if it fails the next one comes soon", async () => {
    world.server.put(snapshotOf(waitingPage()));
    running();
    const session = await openTab();
    world.server.user = null;
    await advance(40_000); // 间隔已经拉到最长
    world.server.before = async () => { await sleep(3_000); };
    while (world.server.calls.at(-1)?.status !== null) await advance(100);
    const polls = world.server.polls().length;
    session.retrySave();
    session.retrySave();
    await advance(100);
    expect(world.server.polls().length - polls).toBe(0);
    await advance(6_000); // 这一次失败后，过 2.8 秒再问，不是 10 秒
    expect(world.server.polls().length - polls).toBe(1);
  });

  test("a task that is followed normally is not asked twice at once", async () => {
    world.server.put(snapshotOf(waitingPage()));
    running();
    const session = await openTab();
    await advance(500);
    const polls = world.server.polls().length;
    session.retrySave();
    await advance(300);
    expect(world.server.polls().length).toBe(polls);
  });
});

describe("not enough credits", () => {
  const refuse = async () => { throw new ApiError("积分不足：本次需要 35", 402); };

  test("leaves nothing on the canvas and no step to undo, however often it is tried", async () => {
    world.server.put(snapshotOf({ id: "p1", name: "第 1 页", nodes: [imageNode("a")], edges: [] }));
    const session = await openTab();
    session.store.select(["a"]);
    const before = JSON.stringify(session.store.get().pages);
    for (let index = 0; index < 3; index += 1) {
      const message = await session.submit({ ...generation, referenceIds: ["a"] }, { x: 0, y: 0 }, refuse, () => undefined).catch((caught: Error) => caught.message);
      expect(message).toBe("积分不足：本次需要 35");
    }
    await advance(2_000);
    expect([JSON.stringify(session.store.get().pages) === before, session.store.get().canUndo, [...session.store.get().selection]]).toEqual([true, false, ["a"]]);
    expect([kinds(stored()), session.get().save.state, session.get().tasks.length]).toEqual([["image"], "saved", 0]);
  });

  test("keeps what the user did in the meantime, and those steps can be undone", async () => {
    world.server.put(snapshotOf({ id: "p1", name: "第 1 页", nodes: [imageNode("a")], edges: [] }));
    const session = await openTab();
    const place = (id: string, x: number) => session.store.edit((pages) => changePage(pages, "p1", (page) => placeNodes(page, new Map([[id, { x }]]))));
    place("a", 1);
    const submitted = session.submit(generation, { x: 0, y: 0 }, async () => { await sleep(1_000); return refuse(); }, () => undefined).catch(() => undefined);
    place("a", 2);
    await advance(1_500);
    await submitted;
    expect([shown(session), session.store.page().nodes[0].x]).toEqual([["image"], 2]);
    session.undo();
    expect([shown(session), session.store.page().nodes[0].x]).toEqual([["image"], 1]);
    session.undo();
    expect([session.store.page().nodes[0].x, session.store.get().canUndo]).toEqual([0, false]);
  });

  test("other refusals still leave the node with its explanation", async () => {
    world.server.put(empty());
    const session = await openTab();
    await session.submit(generation, { x: 0, y: 0 }, async () => { throw new ApiError("提示词不合规", 400); }, () => undefined).catch(() => undefined);
    expect([shown(session)[0], session.store.get().canUndo]).toEqual(["task:failed", true]);
  });

  test("only what belongs to this submission is taken back", () => {
    const pages = [{ ...waitingPage(), nodes: [...waitingPage().nodes, taskNode("n", { taskId: "submit_1" }), slotNode("m1", { taskId: "submit_1" }), taskNode("f", { taskId: "submit_1", status: "failed" })] }];
    expect(dropSubmission(pages, "submit_1")[0].nodes.map((node) => node.id)).toEqual(["t", "s1", "s2", "f"]);
  });
});

describe("the account is checked by the server when submitting and uploading", () => {
  const file = new File([new Uint8Array(10)], "a.png", { type: "image/png" });
  const send = (ownerId: string) => createTask({ prompt: "一只猫", quantity: 2 }, ownerId);

  test("both requests say whose canvas this is", async () => {
    world.server.put(empty());
    const session = await openTab();
    await session.submit(generation, { x: 0, y: 0 }, send, () => undefined);
    await session.upload(file);
    const posts = world.server.calls.filter((call) => call.method === "POST");
    expect(posts.map((call) => [call.url, call.status, call.body?.ownerId])).toEqual([["/api/generation-tasks", 200, "u1"], ["/api/source-images", 200, "u1"]]);
    expect((posts[1].body?.image as File).name).toBe("a.png");
  });

  test("somebody else is signed in and the page does not know: nothing happens, nothing is left on the canvas", async () => {
    for (const action of ["submit", "upload"] as const) {
      world.server.put(snapshotOf({ id: "p1", name: "第 1 页", nodes: [imageNode("a")], edges: [] }));
      let told = 0;
      const session = await openTab({ refreshAccount: () => { told += 1; } });
      const before = JSON.stringify(session.store.get().pages);
      const { created } = world.server;
      world.server.user = "u2";
      const work = action === "submit" ? session.submit(generation, { x: 0, y: 0 }, send, () => undefined) : session.upload(file);
      const message = await work.then(() => "", (caught: Error) => caught.message);
      expect(message).toBe(`当前登录的账号已经换了，这次没有${action === "submit" ? "提交" : "上传"}`);
      expect([session.get().save.state, JSON.stringify(session.store.get().pages) === before, session.store.get().canUndo, world.server.created - created]).toEqual(["otherAccount", true, false, 0]);
      expect(session.get().notice).toBeNull(); // 不是“结果不明”
      expect(told).toBe(action === "submit" ? 1 : 0); // 有人登录着，页头可以更新
      await advance(30_000);
      expect([world.server.saves().some((call) => call.status === 200 && call.body?.ownerId !== "u1"), session.unsaved]).toEqual([false, action === "submit"]);
      world.server.user = "u1";
      session.retrySave();
      await advance(2_000);
      expect([session.get().save.state, session.refusal]).toEqual(["saved", null]);
      session.close();
    }
  });

  test("not known yet whose canvas it is, somebody else's, or closed: neither request is sent", async () => {
    world.server.put(empty());
    const idle = new CanvasSession(emptySnapshot(), { ownerId: "", version: null }, services());
    const foreign = await openTab();
    foreign.checkAccount("u2");
    const crashed = await openTab();
    crashed.crash();
    const sent = world.server.calls.length;
    for (const session of [idle, foreign, crashed]) {
      expect(session.refusal).not.toBeNull();
      expect(await session.submit(generation, { x: 0, y: 0 }, send, () => undefined).then(() => "", (caught: Error) => caught.message)).toBe(session.refusal as string);
      expect(await session.upload(file).then(() => "", (caught: Error) => caught.message)).toBe(session.refusal as string);
      expect(shown(session)).toEqual([]);
    }
    expect(world.server.calls.length).toBe(sent);
  });

  test("an upload that fails for another reason does not lock the canvas", async () => {
    world.server.put(empty());
    const session = await openTab();
    world.server.before = (call) => (call.url === "/api/source-images" ? new Response(JSON.stringify({ error: "参考图过大" }), { status: 413 }) : undefined);
    expect(await session.upload(file).then(() => "", (caught: Error) => caught.message)).toBe("参考图过大");
    expect(session.get().save.state).toBe("saved");
  });
});

describe("what is told and asked", () => {
  test("a successful submission updates the balance in the header, once", async () => {
    world.server.put(empty());
    let told = 0;
    const session = await openTab({ refreshAccount: () => { told += 1; } });
    await session.submit(generation, { x: 0, y: 0 }, accept, () => undefined);
    expect(told).toBe(1);
  });

  test("coming back to the tab while somebody else is signed in: stays locked until the server says it is the owner", async () => {
    world.server.put(empty());
    const session = await openTab();
    session.checkAccount("u2");
    world.server.user = "u2";
    const states = new Set<string>();
    session.subscribe(() => states.add(session.get().save.state));
    for (let index = 0; index < 5; index += 1) { session.retrySave(); await advance(500); expect(session.refusal).not.toBeNull(); }
    world.server.before = () => "drop";
    session.retrySave();
    await advance(2_000);
    expect([...states]).toEqual(["otherAccount"]);
    world.server.before = () => undefined;
    world.server.user = "u1";
    session.retrySave();
    await advance(500);
    expect(session.refusal).toBeNull();
  });
});

test("a kept copy can be cut from: its waiting places are its own", () => {
  const copy = copyOfPage({ ...waitingPage(), nodes: [...waitingPage().nodes, imageNode("a")] }, "副本");
  const [task, first, second, image] = copy.nodes;
  expect([copy.name, copy.id === "p1", image.id]).toEqual(["副本", false, "a"]); // 其余的 id 不变
  expect(new Set(["t", "s1", "s2", task.id, first.id, second.id]).size).toBe(6);
  expect(copy.edges.map((edge) => [edge.from, edge.to])).toEqual([[task.id, first.id], [task.id, second.id]]);
});

test("a task that is gone is forgotten: not asked again by itself, but again when something new waits for it", async () => {
  const asked: number[] = [];
  const gone: string[] = [];
  let trouble = false;
  const follower = new TaskFollower({
    fetchTask: async () => { asked.push(Math.round(performance.now() / 100)); throw new ApiError("任务不存在", 404); },
    onTask: () => undefined, isGone: async () => true, onGone: (id) => { gone.push(id); }, onTrouble: (now) => { trouble = now; }, onSignedOut: () => undefined,
  });
  follower.follow(["task_1"]);
  await advance(60_000, 200);
  expect([asked.length, asked[1] - asked[0], gone, trouble]).toEqual([2, 14, ["task_1"], false]);
  follower.follow(["task_1"]); // 又粘贴了一个等它的位置
  await advance(5_000);
  expect([asked.length, gone.length]).toEqual([4, 2]);
  follower.stop();
});

test("a refusal long ago does not count: each time it takes two in a row", async () => {
  const answers = [404, 200, 200, 404, 200, 404, 404];
  const gone: string[] = [];
  let asked = 0;
  const follower = new TaskFollower({
    fetchTask: async () => { asked += 1; if ((answers[asked - 1] ?? 404) === 404) throw new ApiError("任务不存在", 404); return publicTask("processing"); },
    onTask: () => undefined, isGone: async () => true, onGone: (id) => { gone.push(id); }, onTrouble: () => undefined, onSignedOut: () => undefined,
  });
  follower.follow(["task_1"]);
  await advance(60_000, 200);
  follower.stop();
  expect([asked, gone]).toEqual([answers.length, ["task_1"]]);
});
