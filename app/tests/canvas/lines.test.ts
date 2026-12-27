import { describe, expect, test } from "bun:test";
import { CanvasCommands } from "../../components/canvas/commands";
import type { CanvasPage, CanvasSnapshot } from "../../components/canvas/document";
import { imageNode, snapshotOf } from "../fixtures/canvas";
import { advance, openTab, createWorld } from "./world";

/** 选中自己连的线，用工具条或键盘删除。两处都走 commands.remove */
const world = createWorld();
const page = (id = "p1"): CanvasPage => ({
  id, name: id, nodes: ["a", "b", "c"].map((name) => imageNode(`${id}_${name}`)),
  edges: [["ab", "a", "b"], ["bc", "b", "c"]].map(([name, from, to]) => ({ id: `${id}_${name}`, from: `${id}_${from}`, to: `${id}_${to}`, kind: "relation" as const })),
});
const open = async (...pages: CanvasPage[]) => {
  world.server.put(snapshotOf(...(pages.length > 0 ? pages : [page()])));
  const session = await openTab();
  const { store } = session;
  const shown = () => [store.page().nodes.length, store.page().edges.map((edge) => edge.id).join()];
  return { session, store, commands: new CanvasCommands(session), shown, chosen: () => [[...store.get().selection].join(), store.get().edgeId] };
};

describe("选中的线", () => {
  test("只选中线：只删这条线，撤销一次回来，删掉的结果会保存", async () => {
    const { chosen, commands, session, shown, store } = await open();
    store.selectEdge("p1_ab");
    commands.remove();
    expect([shown(), chosen()]).toEqual([[3, "p1_bc"], ["", null]]);
    session.undo();
    expect([shown(), store.get().canUndo]).toEqual([[3, "p1_ab,p1_bc"], false]);
    session.redo();
    await advance(2_000);
    expect((world.server.row().snapshot as CanvasSnapshot).pages[0].edges.map((edge) => edge.id)).toEqual(["p1_bc"]);
  });

  test("线和节点一起选中：一次全删，撤销一次全回来", async () => {
    const { commands, session, shown, store } = await open();
    store.select(["p1_a"], "p1_bc");
    commands.remove();
    expect(shown()).toEqual([2, ""]); // a 连着的 ab 跟着节点走，bc 是选中的
    session.undo();
    expect([shown(), store.get().canUndo]).toEqual([[3, "p1_ab,p1_bc"], false]);
  });

  test("没有选中线时，删节点不碰别的线；什么都没选时删除不占一步撤销", async () => {
    const { commands, shown, store } = await open();
    commands.remove();
    expect([shown(), store.get().canUndo]).toEqual([[3, "p1_ab,p1_bc"], false]);
    store.select(["p1_a"]);
    commands.remove();
    expect(shown()).toEqual([2, "p1_bc"]);
  });

  test("改选节点、取消选择、换页以后，线不再算选中，不会被接着的删除带走", async () => {
    const { chosen, commands, store } = await open(page(), page("p2"));
    const leave: Array<() => void> = [() => store.select(["p1_a"]), commands.clearSelection, commands.selectAll, () => store.openPage("p2")];
    for (const run of leave) {
      store.openPage("p1");
      store.select([], "p1_ab");
      expect(chosen()).toEqual(["", "p1_ab"]);
      run();
      expect(chosen()[1]).toBeNull();
    }
  });

  test("线不在了就不算选中：撤销掉连线、节点被删", async () => {
    const { chosen, session, store } = await open();
    store.edit((pages) => pages.map((item) => ({ ...item, edges: [...item.edges, { id: "new", from: "p1_a", to: "p1_c", kind: "relation" as const }] })));
    store.selectEdge("new");
    session.undo();
    expect(chosen()).toEqual(["", null]);
    store.selectEdge("p1_ab");
    session.remove(["p1_b"]);
    expect(chosen()).toEqual(["", null]);
  });

  test("剪切只带走节点：线没有进剪贴板，不能跟着没了", async () => {
    const { commands, shown, store } = await open();
    store.select(["p1_a"], "p1_bc");
    commands.cut();
    expect(shown()).toEqual([2, "p1_bc"]);
  });
});
