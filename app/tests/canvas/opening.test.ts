import { describe, expect, test } from "bun:test";
import { loadCanvas } from "../../components/canvas/canvas-api";
import { emptySnapshot } from "../../components/canvas/document";
import type { CanvasSnapshot } from "../../components/canvas/document";
import { addNodes, changePage } from "../../components/canvas/operations";
import { CanvasSession, openCanvas } from "../../components/canvas/session";
import { imageNode, snapshotOf, waitingPage } from "../fixtures/canvas";
import { advance, attachTo, openTab, services, createWorld } from "./world";

const world = createWorld();
const addImage = (session: Awaited<ReturnType<typeof openTab>>) => session.store.edit((pages) => changePage(pages, pages[0].id, (page) => addNodes(page, [imageNode("new")])));
const tldraw = { document: { store: { "shape:1": { typeName: "shape" } }, schema: {} }, session: {} };

describe("读不懂的内容不能被自动保存盖掉", () => {
  test("旧 tldraw 画布（format=null）：用户没有确认放弃之前，动一下不应把它盖掉", async () => {
    const { version } = world.server.put(tldraw, null);
    const opened = openCanvas(await loadCanvas(), services());
    expect(opened).toEqual({ unreadable: "old", ownerId: "u1", version });
    // 用户确认“放弃旧内容，新建画布”以后才开始保存
    const session = new CanvasSession(emptySnapshot(), { ownerId: "u1", version }, services());
    attachTo(session);
    await advance(5_000);
    expect(world.server.row().snapshot).toEqual(tldraw);
    addImage(session);
    await advance(5_000);
    expect([world.server.saves().length, world.server.row().format]).toEqual([1, 1]);
  });

  test("format=null 不会被当成“较早的新格式”转换（null < 1 成立），内容碰巧像新格式也一样", async () => {
    world.server.put(snapshotOf(waitingPage()), null);
    expect(await openTab().catch((caught: Error) => caught.message)).toBe("old");
    await advance(5_000);
    expect(world.server.polls().length).toBe(0);
    expect(world.server.saves().length).toBe(0);
  });

  test("节点全都看不懂的一页：不应悄悄变成空页，再被自动保存盖掉", async () => {
    const page = { id: "p1", name: "第 1 页", nodes: [{ id: "v", kind: "video", x: 0, y: 0, width: 10, height: 10 }], edges: [] };
    world.server.put({ pages: [page], pageId: "p1", viewports: {} });
    const session = await openTab();
    expect(session.get().notice?.text).toBe("画布里有 1 个节点看不懂，没有显示出来。");
    addImage(session);
    session.retrySave();
    session.detach();
    await advance(60_000);
    expect((world.server.row().snapshot as CanvasSnapshot).pages[0].nodes.map((node) => node.id)).toEqual(["v"]); // 确认前一直不保存
    expect([session.get().save.state, session.unfinished]).toEqual(["held", true]);
    session.acceptSkipped();
    await advance(1_000);
    expect((world.server.row().snapshot as CanvasSnapshot).pages[0].nodes.map((node) => node.id)).toEqual(["new"]);
  });

  test("两页里有一页损坏：不应一声不响地少一页，再被自动保存定下来", async () => {
    const good = { id: "p1", name: "第 1 页", nodes: [imageNode("a")], edges: [] };
    const bad = { id: "p2", name: "第 2 页", nodes: [imageNode("b"), imageNode("c")] }; // 少了 edges
    world.server.put({ pages: [good, bad], pageId: "p1", viewports: {} });
    const session = await openTab();
    expect(session.get().notice?.text).toBe("画布里有 1 页看不懂，没有显示出来。");
    addImage(session);
    await advance(5_000);
    expect((world.server.row().snapshot as CanvasSnapshot).pages.length).toBe(2);
  });

  test("所有保存请求都带 baseVersion、format、snapshot，snapshot 不为 null", async () => {
    const session = await openTab(); // 还没有画布
    addImage(session);
    await advance(2_000);
    session.store.undo();
    await advance(2_000);
    session.store.redo();
    session.detach();
    await advance(2_000);
    const saves = world.server.saves();
    expect(saves.length).toBeGreaterThan(2);
    for (const { body, status } of saves) {
      expect(status).toBe(200);
      expect([body !== null && "baseVersion" in body, body?.format, Array.isArray((body?.snapshot as CanvasSnapshot | null)?.pages)]).toEqual([true, 1, true]);
    }
    expect(saves[0].body?.baseVersion).toBe(null);
  });

  test("更新的格式、损坏的内容、存着却读不出来的（snapshot 为 null）：都不打开", async () => {
    for (const [snapshot, format, expected] of [[{ pages: [] }, 2, "newer"], [{ nothing: true }, 1, "damaged"], [null, 1, "damaged"], [{ pages: [] }, 1, "damaged"]] as const) {
      world.server.put(snapshot, format);
      expect(await openTab().catch((caught: Error) => caught.message)).toBe(expected);
    }
    await advance(5_000);
    expect(world.server.saves().length).toBe(0);
  });
});
