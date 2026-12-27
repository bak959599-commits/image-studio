import { describe, expect, test } from "bun:test";
import { canTakeLatest } from "../../components/canvas/compare";
import { emptySnapshot, readSnapshot } from "../../components/canvas/document";
import type { CanvasPage } from "../../components/canvas/document";
import { pageBox, snapToOthers } from "../../components/canvas/geometry";
import {
  alignNodes, bindTask, cancelTask, changePage, copyNodes, createRun, failSubmission, failTask, finishTask, groupNodes, lockNodes, pasteNodes, placedImages,
  placeNodes, removeNodes, removePage, reorderNodes, settleIntoFrames, ungroupNodes, waitingKeys, waitingPlaces, waitingTaskIds,
} from "../../components/canvas/operations";
import type { RunInput } from "../../components/canvas/operations";
import { selectedReferences, selectedTask } from "../../components/canvas/references";
import { imageNode, publicImage, slotNode, snapshotOf, taskNode, waitingPage } from "../fixtures/canvas";

const input = (extra: Partial<RunInput> = {}): RunInput => ({
  prompt: "一只猫", mode: "text_to_image", size: "auto", resolution: "auto", quality: "", quantity: 2, modelId: "m", modelName: "模型", referenceIds: [], ...extra,
});
const page = (nodes: CanvasPage["nodes"], edges: CanvasPage["edges"] = []): CanvasPage => ({ id: "p1", name: "第 1 页", nodes, edges });
const kinds = (pages: CanvasPage[]) => pages[0].nodes.map((node) => `${node.kind}${"status" in node ? `:${node.status}` : ""}`);

describe("saved canvas", () => {
  test("a saved canvas reads back the same", () => {
    const snapshot = { ...snapshotOf(waitingPage()), viewports: { p1: { x: 1, y: 2, zoom: 0.5 } } };
    expect(readSnapshot(JSON.parse(JSON.stringify(snapshot)))).toEqual({ snapshot, skipped: { pages: 0, nodes: 0 } });
  });

  test("content that is not a canvas is refused instead of becoming an empty one", () => {
    for (const value of [null, 1, "x", [], {}, { pages: [] }, { pages: [{}] }, { document: { store: {} }, session: {} }]) {
      expect(readSnapshot(value)).toBeNull();
    }
  });

  test("a damaged node is skipped together with its connections", () => {
    const damaged = page([imageNode("a"), { ...imageNode("b"), width: 0 }, { ...imageNode("c"), url: "//example.com/x.png" }], [
      { id: "e", from: "a", to: "b", kind: "relation" },
    ]);
    const read = readSnapshot(snapshotOf(damaged));
    expect(read?.snapshot.pages[0].nodes.map((node) => node.id)).toEqual(["a"]);
    expect(read?.snapshot.pages[0].edges).toEqual([]);
    expect(read?.skipped).toEqual({ pages: 0, nodes: 2 });
  });

  test("a new canvas has one empty page", () => {
    expect(emptySnapshot().pages.map((item) => item.nodes.length)).toEqual([0]);
  });
});

describe("a generation on the canvas", () => {
  test("is placed right of its references and connected to them", () => {
    const start = page([imageNode("a", { taskId: "task_0" }), imageNode("b", { y: 300 })]);
    const run = createRun(start, input({ referenceIds: ["b", "a"], quantity: 4, submissionId: "submit_1" }), { x: 0, y: 0 });
    const [task, ...slots] = run.page.nodes.slice(2);
    expect(task).toMatchObject({ kind: "task", x: 276, y: 138, status: "running", taskId: "submit_1", referenceCount: 2, branchCount: 1 });
    expect(slots.map((node) => node.x > task.x + task.width)).toEqual([true, true, true, true]);
    expect(run.page.edges.map((edge) => edge.kind)).toEqual(["reference", "reference", "output", "output", "output", "output"]);
  });

  test("does not cover what is already there", () => {
    const first = createRun(page([]), input({ quantity: 4 }), { x: 0, y: 0 });
    const second = createRun(first.page, input({ quantity: 1 }), { x: 0, y: 0 });
    expect(second.box.y).toBeGreaterThanOrEqual(first.box.y + first.box.height);
    const fromImage = createRun(createRun(page([imageNode("a")]), input({ referenceIds: ["a"] }), { x: 0, y: 0 }).page, input({ referenceIds: ["a"] }), { x: 0, y: 0 });
    const tops = fromImage.page.nodes.filter((node) => node.kind === "task").map((node) => node.y);
    expect(tops[1] - tops[0]).toBeGreaterThanOrEqual(224);
  });

  test("binding, finishing and failing only touch the shapes that are waiting for it", () => {
    const run = createRun(page([]), input({ submissionId: "submit_1" }), { x: 0, y: 0 });
    const bound = bindTask([run.page], "submit_1", "task_1");
    expect([waitingTaskIds([run.page]), waitingKeys([run.page])]).toEqual([[], ["submit_1"]]);
    expect(waitingTaskIds(bound)).toEqual(["task_1"]);
    expect(kinds(failSubmission([run.page], "submit_1", "积分不足"))).toEqual(["task:failed", "slot:failed", "slot:failed"]);
    expect(failSubmission(bound, "submit_1", "晚到的错误")).toBe(bound);
    expect(kinds(failTask(bound, "task_1", "失败"))).toEqual(["task:failed", "slot:failed", "slot:failed"]);
    expect(failTask(bound, "task_2", "别的任务")).toBe(bound);
    const done = finishTask(bound, { id: "task_1", images: [publicImage("i1"), publicImage("i2")], errorMessage: null });
    expect(kinds(done)).toEqual(["task:succeeded", "image", "image"]);
    expect(done[0].edges).toEqual(bound[0].edges);
  });

  test("a submission without an answer is remembered as possibly paid", () => {
    const run = createRun(page([]), input({ submissionId: "submit_1" }), { x: 0, y: 0 });
    expect(failSubmission([run.page], "submit_1", "没有答复", true)[0].nodes[0]).toMatchObject({ status: "failed", unsure: true, taskId: "" });
    expect("unsure" in failSubmission([run.page], "submit_1", "积分不足")[0].nodes[0]).toBe(false);
  });

  test("images are placed once, however often the result arrives", () => {
    const task = { id: "task_1", images: [publicImage("i1"), publicImage("i2")], errorMessage: null };
    const once = finishTask([waitingPage()], task);
    expect(finishTask(once, task)).toBe(once);
  });

  test("images keep their proportions inside the place they fill", () => {
    const wide = publicImage("i1", { pixelWidth: 2048, pixelHeight: 1024 });
    const [, first] = finishTask([waitingPage()], { id: "task_1", images: [wide], errorMessage: "只生成了 1 张" })[0].nodes;
    expect(first).toMatchObject({ id: "s1", x: 436, y: 70, width: 280, height: 140 });
  });

  test("missing images say why, and removed places are not filled again", () => {
    const partial = finishTask([waitingPage()], { id: "task_1", images: [publicImage("i1")], errorMessage: "只生成了 1 张" });
    expect(partial[0].nodes[2]).toMatchObject({ kind: "slot", status: "failed", error: "只生成了 1 张" });
    expect(finishTask(partial, { id: "task_1", images: [publicImage("i1"), publicImage("i2")], errorMessage: null })).toBe(partial);
    const removed = [removeNodes(waitingPage(), ["s1"])];
    const done = finishTask(removed, { id: "task_1", images: [publicImage("i1"), publicImage("i2")], errorMessage: null });
    expect(kinds(done)).toEqual(["task:succeeded", "image"]);
    expect(done[0].nodes[1]).toMatchObject({ id: "s2", imageId: "i2" }); // 留下的是第二个位置，放第二张
  });

  test("when only some images were made, they go to the places that are left, none is dropped or placed twice", () => {
    const four = (...places: number[]) => [page([taskNode("t", { quantity: 4 }), ...places.map((place) => slotNode(`q${place}`, { place, x: 400 * place }))])];
    const made = (...ids: string[]) => ({ id: "task_1", images: ids.map((id) => publicImage(id)), errorMessage: "只生成了一部分" });
    const result = (pages: CanvasPage[], task: ReturnType<typeof made>) => finishTask(pages, task).flatMap((item) => item.nodes.flatMap((node) => (node.kind === "image" ? [`${node.id}:${node.imageId}`] : node.kind === "slot" ? [`${node.id}:${node.status}`] : [])));
    expect(result(four(0, 1, 2, 3), made("a", "b"))).toEqual(["q0:a", "q1:b", "q2:failed", "q3:failed"]);
    expect(result(four(2, 3), made("a", "b"))).toEqual(["q2:a", "q3:b"]);
    expect(result(four(1, 3), made("a", "b"))).toEqual(["q1:b", "q3:a"]);
    expect(result(four(3), made("a", "b"))).toEqual(["q3:a"]);
    expect(result([...four(3), { ...four(0)[0], id: "p2" }], made("a"))).toEqual(["q3:failed", "q0:a"]); // 自己的位置还在别的页上
    expect(result([page([...four(3)[0].nodes, imageNode("x", { imageId: "a", taskId: "task_1" })])], made("a"))).toEqual(["q3:failed", "x:a"]); // 已经放过了
  });

  test("a kept copy still gets its images after the original page has them; only a partial result is not repeated", () => {
    const [done] = finishTask([waitingPage()], { id: "task_1", images: [publicImage("i1"), publicImage("i2")], errorMessage: null });
    const images = (pages: CanvasPage[]) => pages.map((item) => item.nodes.flatMap((node) => (node.kind === "image" ? [node.imageId] : [])));
    expect(images(finishTask([done, waitingPage("p2")], { id: "task_1", images: [publicImage("i1"), publicImage("i2")], errorMessage: null }))).toEqual([["i1", "i2"], ["i1", "i2"]]);
  });

  test("every place gets its own image, also when they are apart or pasted after the end", () => {
    const task = { id: "task_1", images: [publicImage("i1"), publicImage("i2")], errorMessage: null };
    const apart = [removeNodes(waitingPage(), ["s1"]), { ...page([slotNode("s1")]), id: "p2" }];
    expect(finishTask(apart, task).map((item) => item.nodes.flatMap((node) => (node.kind === "image" ? [node.imageId] : [])))).toEqual([["i2"], ["i1"]]);
    const cut = copyNodes(waitingPage(), ["s1"]);
    const late = pasteNodes(finishTask([removeNodes(waitingPage(), ["s1"])], task), "p1", cut, { x: 0, y: 0 }).pages;
    expect(finishTask(late, task)[0].nodes.flatMap((node) => (node.kind === "image" ? [node.imageId] : []))).toEqual(["i2", "i1"]);
    expect(placedImages(finishTask(late, task), "task_1")).toBe(2);
    const copy = pasteNodes(finishTask([waitingPage()], { ...task, images: [publicImage("i1")] }), "p1", copyNodes(finishTask([waitingPage()], task)[0], ["s1"]), { x: 9, y: 9 }).pages;
    expect([copy[0].nodes.filter((node) => node.kind === "image").length, placedImages(copy, "task_1")]).toEqual([2, 1]); // 复制出来的不算另一张
    expect(createRun(page([]), input({ quantity: 4 }), { x: 0, y: 0 }).page.nodes.flatMap((node) => (node.kind === "slot" ? [node.place] : []))).toEqual([0, 1, 2, 3]);
  });

  test("more images than requested are placed next to the last one", () => {
    const images = ["i1", "i2", "i3"].map((id) => publicImage(id));
    const done = finishTask([waitingPage()], { id: "task_1", images, errorMessage: null });
    expect(kinds(done)).toEqual(["task:succeeded", "image", "image", "image"]);
    expect(done[0].edges.length).toBe(3);
    expect(finishTask([waitingPage()], { id: "task_1", images, errorMessage: null })).toEqual(done);
  });

  test("stopping removes the places and their connections", () => {
    const stopped = cancelTask([waitingPage()], "task_1", "已停止");
    expect(kinds(stopped)).toEqual(["task:canceled"]);
    expect(stopped[0].edges).toEqual([]);
    const failed = page([taskNode("t"), slotNode("s1", { status: "failed", error: "上次的说明" }), slotNode("s2")]);
    expect(kinds(cancelTask([failed], "task_1", "已停止"))).toEqual(["task:canceled", "slot:failed"]); // 已经失败的说明留着
  });

  test("a failed submission leaves no number behind", () => {
    const run = createRun(page([]), input({ submissionId: "submit_1" }), { x: 0, y: 0 }).page;
    const failed = failSubmission([run], "submit_1", "积分不足");
    expect(failed[0].nodes.map((node) => ("taskId" in node ? node.taskId : null))).toEqual(["", "", ""]);
  });
});

describe("references", () => {
  const finished = finishTask([waitingPage()], { id: "task_1", images: [publicImage("i1"), publicImage("i2")], errorMessage: null })[0];
  const withUpload = { ...finished, nodes: [...finished.nodes, imageNode("u", { x: -500 })], edges: [...finished.edges, { id: "r", from: "u", to: "t", kind: "reference" as const }] };

  test("selected images win over selected tasks, which stand for their results", () => {
    expect(selectedReferences(withUpload, new Set(["t"])).map((item) => [item.imageId, item.via])).toEqual([["i1", "task"], ["i2", "task"]]);
    expect(selectedReferences(withUpload, new Set(["t", "u"])).map((item) => item.imageId)).toEqual(["img_u"]);
    expect(selectedReferences(withUpload, new Set())).toEqual([]);
  });

  test("the same image twice counts once, and the order follows the canvas", () => {
    const start = page([imageNode("b", { y: 300 }), imageNode("a"), imageNode("copy", { x: 900, imageId: "img_a" })]);
    expect(selectedReferences(start, new Set(["a", "b", "copy"])).map((item) => item.imageId)).toEqual(["img_a", "img_b"]);
  });

  test("a selected result leads back to its task", () => {
    expect(selectedTask(withUpload, new Set(["s2"]))).toMatchObject({ mode: "image_to_image", depth: 1, node: { id: "t" } });
    expect(selectedTask(withUpload, new Set(["u"]))).toBeNull();
    const next = { ...withUpload, nodes: [...withUpload.nodes, taskNode("n", { taskId: "task_2" })], edges: [...withUpload.edges, { id: "q", from: "s1", to: "n", kind: "reference" as const }] };
    expect(selectedTask(next, new Set(["n"]))?.depth).toBe(2);
    const orphan = { ...next, nodes: next.nodes.filter((node) => node.id !== "t") };
    expect(selectedTask(orphan, new Set(["n"]))?.depth).toBe(2); // 上一轮的任务节点删掉了，图还在，仍然算一轮
  });

  test("results are found without their lines, and only reference lines count as input", () => {
    const unlinked = { ...withUpload, edges: [] };
    expect(selectedReferences(unlinked, new Set(["t"])).map((item) => item.imageId)).toEqual(["i1", "i2"]);
    expect(selectedTask(unlinked, new Set(["t"]))?.results.length).toBe(2);
    const own = { ...finished, nodes: [...finished.nodes, imageNode("u")], edges: [...finished.edges, { id: "own", from: "u", to: "t", kind: "relation" as const }] };
    expect(selectedTask(own, new Set(["t"]))).toMatchObject({ incoming: [], mode: "text_to_image" }); // 用户自己连的线不改变任务用过的参考图
  });

  test("a selected frame stands for the images in it", () => {
    const grouped = groupNodes(page([imageNode("a"), imageNode("b", { x: 300 }), imageNode("c", { x: 2_000 })]), ["a", "b"])!;
    expect(selectedReferences(grouped.page, new Set([grouped.frameId])).map((item) => item.imageId)).toEqual(["img_a", "img_b"]);
  });
});

describe("editing", () => {
  test("removing a frame removes its content, but never locked nodes", () => {
    const grouped = groupNodes(page([imageNode("a"), imageNode("b", { x: 300 })]), ["a", "b"])!;
    expect(removeNodes(grouped.page, [grouped.frameId]).nodes).toEqual([]);
    const locked = lockNodes(grouped.page, ["b"], true);
    expect(removeNodes(locked, [grouped.frameId]).nodes.map((node) => node.kind)).toEqual(["frame", "image"]);
  });

  test("grouping and ungrouping keep everything where it was", () => {
    const start = page([imageNode("a", { x: 50, y: 60 }), imageNode("b", { x: 300 })]);
    const grouped = groupNodes(start, ["a", "b"])!;
    const inside = grouped.page.nodes.find((node) => node.id === "a")!;
    expect(inside.parentId).toBe(grouped.frameId);
    expect(pageBox(grouped.page, inside)).toMatchObject({ x: 50, y: 60 });
    expect(ungroupNodes(grouped.page, [grouped.frameId]).page).toEqual(start);
  });

  test("grouping leaves locked nodes alone", () => {
    const start = lockNodes(page([imageNode("a"), imageNode("b", { x: 300 }), imageNode("c", { x: 900 })]), ["c"], true);
    const grouped = groupNodes(start, ["a", "b", "c"])!;
    expect(grouped.page.nodes.filter((node) => node.parentId).map((node) => node.id)).toEqual(["a", "b"]);
    expect(grouped.page.nodes[0].width).toBeLessThan(600); // 框也没有为它撑大
  });

  test("copying keeps the place on the page, with or without the frame, and pastes unlocked", () => {
    const start = [groupNodes(page([imageNode("a", { x: 500, y: 600 }), imageNode("b", { x: 900, y: 600 })]), ["a", "b"])!.page];
    const frameId = start[0].nodes[0].id;
    const alone = pasteNodes(start, "p1", copyNodes(start[0], ["a"]), { x: 10, y: 20 });
    expect(alone.pages[0].nodes.at(-1)).toMatchObject({ x: 510, y: 620 });
    expect(alone.pages[0].nodes.at(-1)?.parentId).toBe(undefined);
    const whole = pasteNodes(start, "p1", copyNodes(start[0], [frameId]), { x: 10, y: 20 }).pages[0];
    expect(whole.nodes.slice(3).map((node) => pageBox(whole, node)).slice(1).map(({ x, y }) => [x, y])).toEqual([[510, 620], [910, 620]]);
    const locked = [lockNodes(page([imageNode("a")]), ["a"], true)];
    expect(Boolean(pasteNodes(locked, "p1", copyNodes(locked[0], ["a"]), { x: 0, y: 0 }).pages[0].nodes[1].locked)).toBe(false);
  });

  test("a node belongs to the frame it is dropped in, and leaves when dragged out", () => {
    const frame = { id: "f", kind: "frame" as const, title: "组", x: 1000, y: 0, width: 500, height: 500 };
    const start = page([frame, imageNode("a")]);
    const dropped = settleIntoFrames(placeNodes(start, new Map([["a", { x: 1100, y: 100 }]])), ["a"]);
    expect(dropped.nodes[1]).toMatchObject({ parentId: "f", x: 100, y: 100 });
    const out = settleIntoFrames(placeNodes(dropped, new Map([["a", { x: -900, y: 100 }]])), ["a"]);
    expect(out.nodes[1]).toEqual(imageNode("a", { x: 100, y: 100 }));
  });

  test("aligning and spreading", () => {
    const start = page([imageNode("a"), imageNode("b", { x: 250, y: 40 }), imageNode("c", { x: 900, y: 80 })]);
    expect(alignNodes(start, ["a", "b", "c"], "top").nodes.map((node) => node.y)).toEqual([0, 0, 0]);
    expect(alignNodes(start, ["a", "b", "c"], "spread-x").nodes.map((node) => node.x)).toEqual([0, 450, 900]);
    expect(alignNodes(start, ["a"], "top")).toBe(start);
    expect(reorderNodes(start, ["a"], "front").nodes.map((node) => node.id)).toEqual(["b", "c", "a"]);
  });

  test("copies get new ids and keep their connections", () => {
    const start = [page([imageNode("a"), imageNode("b")], [{ id: "e", from: "a", to: "b", kind: "relation" }])];
    const { ids, pages } = pasteNodes(start, "p1", copyNodes(start[0], ["a", "b"]), { x: 20, y: 20 });
    expect(new Set(pages[0].nodes.map((node) => node.id)).size).toBe(4);
    expect(pages[0].edges[1]).toMatchObject({ from: ids[0], to: ids[1] });
  });

  test("a copy of a running task is only its settings, but cut and paste keeps waiting", () => {
    const start = [waitingPage()];
    const copied = copyNodes(start[0], ["t", "s1", "s2"]);
    const duplicated = pasteNodes(start, "p1", copied, { x: 0, y: 0 }).pages;
    expect(kinds(duplicated).slice(3)).toEqual(["task:draft", "slot:draft", "slot:draft"]);
    expect(duplicated[0].edges.slice(2).map((edge) => edge.kind)).toEqual(["draft", "draft"]);
    const cut = changePage(start, "p1", (item) => removeNodes(item, ["t", "s1", "s2"]));
    const moved = pasteNodes(cut, "p1", copied, { x: 0, y: 0 }).pages;
    expect(waitingTaskIds(moved)).toEqual(["task_1"]);
    expect(kinds(pasteNodes(moved, "p1", copied, { x: 0, y: 0 }).pages).slice(3)).toEqual(["task:draft", "slot:draft", "slot:draft"]);
  });

  test("cutting only one place and pasting it keeps it waiting and connected", () => {
    const start = [waitingPage()];
    const copied = copyNodes(start[0], ["s2"]);
    const { pages } = pasteNodes(changePage(start, "p1", (item) => removeNodes(item, ["s2"])), "p1", copied, { x: 500, y: 0 });
    expect([waitingPlaces(pages).get("task_1"), pages[0].edges.length]).toEqual([2, 2]);
    expect(kinds(pasteNodes(pages, "p1", copied, { x: 9, y: 9 }).pages).at(-1)).toBe("slot:draft");
  });

  test("the last page cannot be removed, and nothing changes when there is nothing to change", () => {
    const pages = [waitingPage()];
    expect(removePage(pages, "p1")).toBe(pages);
    expect(changePage(pages, "p1", (item) => placeNodes(item, new Map([["t", { x: 0, y: 0 }]])))).toBe(pages);
  });

  test("dragging snaps to the nearest edge or centre", () => {
    const result = snapToOthers({ x: 103, y: 400, width: 200, height: 100 }, [{ x: 100, y: 0, width: 200, height: 200 }], 6);
    expect(result.dx).toBe(-3);
    expect(result.dy).toBe(0);
    expect(result.guides).toEqual([{ axis: "x", at: 100, from: 0, to: 500 }]);
  });
});

describe("taking the newer canvas without asking", () => {
  const saved = [waitingPage()];
  const task = { id: "task_1", images: [publicImage("i1"), publicImage("i2", { pixelHeight: 512 })], errorMessage: null };
  const local = finishTask(saved, task);
  const take = (latest: CanvasPage[], mine = local, needed = ["task_1"]) => canTakeLatest({ untouched: local, local: mine, latest, needed });

  test("any edit of the user counts, however small", () => {
    const edits: Array<(item: CanvasPage) => CanvasPage> = [
      (item) => placeNodes(item, new Map([["t", { x: 5 }]])),
      (item) => ({ ...item, nodes: [...item.nodes, imageNode("new")] }),
      (item) => removeNodes(item, ["t"]),
      (item) => ({ ...item, edges: item.edges.slice(1) }),
      (item) => ({ ...item, name: "改名" }),
      (item) => reorderNodes(item, ["t"], "front"),
      (item) => groupNodes(item, ["s1"])?.page ?? item,
      (item) => createRun(item, input({ submissionId: "submit_2" }), { x: 0, y: 0 }).page, // 发起生成也是改动
    ];
    expect(take(local)).toBe(true);
    for (const edit of edits) {
      expect(take(local, changePage(local, "p1", edit))).toBe(false);
    }
    expect(take(local, [...local, waitingPage("p2")])).toBe(false);
  });

  test("is allowed only when the newer canvas can still show the images", () => {
    const moved = changePage(saved, "p1", (item) => placeNodes(item, new Map([["t", { x: 50 }]])));
    expect(take(moved)).toBe(true);
    expect(take(changePage(moved, "p1", (item) => removeNodes(item, ["s1"])))).toBe(false);
    expect(take([page([])])).toBe(false);
    expect(take([page([taskNode("t")])])).toBe(false);
    expect(take([page([])], local, ["task_gone"])).toBe(true); // 早就不在这里的任务不用管
    const onlyTask = [page([taskNode("t", { status: "succeeded" })])]; // 图都被删掉了，只剩任务节点
    expect(canTakeLatest({ untouched: onlyTask, local: onlyTask, latest: [page([])], needed: ["task_1"] })).toBe(false);
    expect(canTakeLatest({ untouched: onlyTask, local: onlyTask, latest: onlyTask, needed: ["task_1"] })).toBe(true);
  });
});
