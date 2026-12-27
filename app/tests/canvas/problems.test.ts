import { describe, expect, test } from "bun:test";
import { CanvasRequestError, loadCanvas } from "../../components/canvas/canvas-api";
import { addNodes, changePage } from "../../components/canvas/operations";
import type { RunInput } from "../../components/canvas/operations";
import { problemText, refusalText } from "../../components/canvas/problem-text";
import type { CanvasSession } from "../../components/canvas/session";
import { imageNode, publicTask, snapshotOf, waitingPage } from "../fixtures/canvas";
import { ApiError, advance, openTab, createWorld } from "./world";

/** 服务器内部的报错不给用户看，换成“什么没做成、接下来怎么办”。打开画布时的说明在 page.test.ts 里 */
const world = createWorld();
const raw = "SQLITE_BUSY: database is locked";
const reply = (status: number, error?: string) => new Response(error === undefined ? "<html>Bad Gateway</html>" : JSON.stringify({ error }), { status });
const failWhen = (matches: (url: string, method: string) => boolean, status: number, error?: string) => {
  world.server.before = ({ method, url }) => (matches(url, method) ? reply(status, error) : undefined);
};
const add = (session: CanvasSession) => session.store.edit((pages) => changePage(pages, pages[0].id, (page) => addNodes(page, [imageNode("new")])));
const saveMessage = (session: CanvasSession) => { const { save } = session.get(); return "message" in save ? [save.state, save.message] : [save.state]; };
const generation: RunInput = { prompt: "一只猫", mode: "text_to_image", size: "auto", resolution: "auto", quality: "", quantity: 1, modelId: "m", modelName: "模型", referenceIds: [] };

describe("出错说明", () => {
  test("500 和 5xx 不显示原文，写中文的也不显示；4xx 的中文照用，没有中文的换成固定说明", () => {
    const text = (status: number, message: string) => problemText(new ApiError(message, status), "图片没有加入画布");
    expect(text(500, raw)).toBe("图片没有加入画布：服务器出错了，请稍后再试。");
    expect(text(500, "数据库 generated_images 出错")).toBe("图片没有加入画布：服务器出错了，请稍后再试。");
    expect(text(502, "请求失败：502")).toBe("图片没有加入画布：网站暂时没有答复，可能正在重启，请稍后再试。");
    expect(text(503, raw)).toBe("图片没有加入画布：网站暂时没有答复，可能正在重启，请稍后再试。");
    expect(text(413, "图片不能超过 20 MB")).toBe("图片没有加入画布：图片不能超过 20 MB");
    expect(text(400, "Required")).toBe("图片没有加入画布：服务器没有接受这次请求（400），请稍后再试。");
    expect(refusalText(409, undefined)).toBe("服务器没有接受这次请求（409）");
  });

  test("没有收到答复时说检查网络；画布接口的错误和别的接口一样处理", () => {
    const offline = "历史素材没有加载出来：连不上服务器，请检查网络后再试。";
    expect([new TypeError("Failed to fetch"), new Error("没有收到服务器的答复，请检查网络"), new CanvasRequestError("连不上服务器", null), "x"].map((caught) => problemText(caught, "历史素材没有加载出来"))).toEqual(Array(4).fill(offline));
    expect(problemText(new CanvasRequestError("服务器出错了", 500), "没有下载成功")).toBe("没有下载成功：服务器出错了，请稍后再试。");
    expect(problemText(new CanvasRequestError("缺少画布内容", 400), "没有下载成功")).toBe("没有下载成功：缺少画布内容");
  });

  test("保存：5xx 说在重试并真的重试，4xx 照用中文", async () => {
    world.server.put(snapshotOf(waitingPage()));
    for (const [status, error, shown] of [[500, raw, "服务器出错了"], [502, undefined, "网站暂时没有答复，可能正在重启"], [504, "upstream timed out", "网站暂时没有答复，可能正在重启"]] as const) {
      const session = await openTab();
      failWhen((_url, method) => method === "PUT", status, error);
      add(session);
      await advance(2_000);
      expect(saveMessage(session)).toEqual(["retrying", shown]);
      world.server.before = () => undefined;
      await advance(70_000, 500);
      expect(saveMessage(session)).toEqual(["saved"]);
      session.store.undo();
      await advance(3_000);
      session.close();
    }
    for (const [error, shown] of [["画布内容过大，请先删除不需要的素材后再保存", "画布内容过大，请先删除不需要的素材后再保存"], ["Too large", "服务器没有接受这次请求（413）"]]) {
      const session = await openTab();
      failWhen((_url, method) => method === "PUT", 413, error);
      add(session);
      await advance(2_000);
      expect(saveMessage(session)).toEqual(["rejected", shown]);
      world.server.before = () => undefined;
      session.store.undo();
      await advance(3_000);
      session.close();
    }
  });

  test("停止任务", async () => {
    world.server.put(snapshotOf(waitingPage()));
    world.server.tasks.set("task_1", publicTask("processing", { id: "task_1", quantity: 2 }));
    const session = await openTab();
    const stop = async (status: number, error?: string) => {
      failWhen((url) => url.endsWith("/cancel"), status, error);
      await session.stopTask("task_1");
      return session.get().notice?.text;
    };
    expect(await stop(500, raw)).toBe("没有停止：服务器出错了，请稍后再试。");
    expect(await stop(502)).toBe("没有停止：网站暂时没有答复，可能正在重启，请稍后再试。");
    expect(await stop(409, "任务正在收尾，不能停止")).toBe("没有停止：任务正在收尾，不能停止");
    world.server.before = ({ url }) => (url.endsWith("/cancel") ? "drop" : undefined);
    await session.stopTask("task_1");
    expect(session.get().notice?.text).toBe("没有收到停止的答复，任务可能还在继续。请检查网络，再点一次停止。");
  });

  test("提交被拒绝：节点和按钮旁边都不显示没有中文的原文，状态码留着；中文的照用", async () => {
    world.server.put(snapshotOf({ id: "p1", name: "第 1 页", nodes: [], edges: [] }));
    const session = await openTab();
    const refuse = async (caught: ApiError) => {
      const thrown = await session.submit(generation, { x: 0, y: 0 }, () => Promise.reject(caught), () => undefined).then(() => null, (error: ApiError) => error);
      const node = session.store.page().nodes.filter((item) => item.kind === "task").at(-1);
      return [thrown?.message, thrown?.status, node && "error" in node ? node.error : null];
    };
    expect(await refuse(new ApiError("Invalid enum value", 400))).toEqual(["服务器没有接受这次请求（400）", 400, "服务器没有接受这次请求（400）"]);
    expect(await refuse(new ApiError("当前模型已下线", 400))).toEqual(["当前模型已下线", 400, "当前模型已下线"]);
  });

  test("处理保存冲突时读不到最新内容；任务查不到时节点上的说明", async () => {
    const { server } = world;
    server.put(snapshotOf(waitingPage()));
    server.tasks.set("task_1", publicTask("processing", { id: "task_1", quantity: 2 }));
    const session = await openTab();
    server.put(snapshotOf({ id: "p1", name: "别处", nodes: [], edges: [] }));
    add(session);
    await advance(2_000);
    expect(session.get().save.state).toBe("conflict");
    failWhen((url) => url === "/api/canvas-project", 500, raw);
    await session.resolveConflict("latest");
    expect(session.get().notice?.text).toBe("没有读到最新内容：服务器出错了。请再选一次。");
    failWhen((url) => url === "/api/generation-tasks/task_1", 404, "Not found");
    await advance(5_000);
    expect(JSON.stringify(session.store.page().nodes)).toContain("服务器没有接受这次请求（404）");
  });

  test("成功的答复里没有画布，也算没读到", async () => {
    world.server.before = () => new Response("<html>登录</html>", { status: 200 });
    expect(await loadCanvas().catch((caught: CanvasRequestError) => [caught.message, caught.status])).toEqual(["网站暂时没有答复，可能正在重启", 502]);
  });
});
