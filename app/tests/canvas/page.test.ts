import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { CanvasSnapshot } from "../../components/canvas/document";
import { guardLinks, keepCanvas, keptCanvas } from "../../components/canvas/kept-canvas";
import { CanvasOpener } from "../../components/canvas/opening";
import type { OpenedCanvas, CanvasSession } from "../../components/canvas/session";
import { addNodes, changePage } from "../../components/canvas/operations";
import { imageNode, snapshotOf, waitingPage } from "../fixtures/canvas";
import { advance, attachTo, openTab, services, sleep, createWorld } from "./world";

/** 打开画布页、离开、回来、放弃重来，以及离开前的提醒。没有浏览器，window 和 document 用够用的假对象 */
const world = createWorld();
const globals = globalThis as unknown as Record<string, unknown>;
const names = ["window", "document", "Element"];
const saved = Object.fromEntries(names.map((name) => [name, globals[name]]));
class FakeElement {
  constructor(private readonly link: object | null) {}
  closest(selector: string): object | null { return selector === "a[href]" ? this.link : null; }
}
const handlers = new Map<string, Set<(event: object) => void>>();
const target = {
  addEventListener: (type: string, run: (event: object) => void) => handlers.set(type, (handlers.get(type) ?? new Set()).add(run)),
  removeEventListener: (type: string, run: (event: object) => void) => handlers.get(type)?.delete(run),
};
let asked: string[] = [];
let answer = false;

beforeEach(() => {
  handlers.clear();
  asked = [];
  answer = false;
  Object.assign(globals, { Element: FakeElement, document: target, window: { ...target, location: { pathname: "/canvas" }, confirm: (text: string) => { asked.push(text); return answer; } } });
});
afterEach(() => {
  keepCanvas(null);
  Object.assign(globals, saved);
});

/** 现在关页面、刷新、登录后整页跳转，浏览器会不会先问 */
const asksOnUnload = (): boolean => { let prevented = false; handlers.get("beforeunload")?.forEach((run) => run({ preventDefault: () => { prevented = true; } })); return prevented; };
const blank = (...ids: string[]) => snapshotOf({ id: "p1", name: "第 1 页", nodes: ids.map((id) => imageNode(id)), edges: [] });
const add = (session: CanvasSession, id: string) => session.store.edit((pages) => changePage(pages, pages[0].id, (page) => addNodes(page, [imageNode(id)])));
const stored = () => world.server.row().snapshot as CanvasSnapshot;

/** 一次进入画布页，像 use-canvas-session.ts 那样 */
const enter = async (userId: string | undefined = "u1") => {
  const shell = { userId, told: 0 };
  const opener = new CanvasOpener(services(), () => ({ userId: shell.userId, refreshAccount: () => { shell.told += 1; } }));
  const leave = opener.start();
  await advance(100);
  const session = (): CanvasSession => {
    const { opened } = opener.get();
    if (!opened || !("session" in opened)) throw new Error("没有打开");
    return opened.session;
  };
  return { opener, leave, session, shell, reason: () => { const { opened } = opener.get(); return opened && "unreadable" in opened ? opened.unreadable : null; } };
};

describe("离开前的提醒", () => {
  test("平常不问；存不上时问，存好后不再问", async () => {
    world.server.put(blank());
    const page = await enter();
    const session = page.session();
    attachTo(session);
    add(session, "a");
    expect(asksOnUnload()).toBe(false);
    await advance(2_000);
    expect(asksOnUnload()).toBe(false);
    world.server.user = null;
    add(session, "b");
    await advance(2_000);
    expect(asksOnUnload()).toBe(true);
    world.server.user = "u1";
    session.retrySave();
    await advance(1_000);
    expect([asksOnUnload(), stored().pages[0].nodes.length]).toEqual([false, 2]);
  });

  test("有看不懂的内容、或换了账号以后才编辑的：也问。什么都没改时不问", async () => {
    for (const reason of ["held", "otherAccount"]) {
      world.server.put(reason === "held" ? { ...blank(), pages: [{ ...blank().pages[0], nodes: [{ id: "v", kind: "video", x: 0, y: 0, width: 1, height: 1 }] }] } : blank());
      const session = (await enter()).session();
      if (reason === "otherAccount") session.checkAccount("u2");
      await advance(1_000);
      expect([session.get().save.state, asksOnUnload()]).toEqual([reason, false]);
      add(session, "a");
      expect([reason, asksOnUnload()]).toEqual([reason, true]);
      keepCanvas(null);
    }
  });

  test("网络没有回音、一次次重试：从第一次失败起一直问，直到存上", async () => {
    world.server.put(blank());
    const session = (await enter()).session();
    world.server.before = () => new Promise(() => undefined);
    add(session, "a");
    await advance(50_000, 200);
    let count = 0;
    for (let second = 0; second < 200; second += 1) { await advance(1_000, 250); count += asksOnUnload() ? 1 : 0; }
    expect(count).toBe(200);
  });

  test("离开画布页以后仍然问，回来还是同一份；换成另一份以后不再管旧的", async () => {
    world.server.put(blank());
    const first = await enter();
    const session = first.session();
    attachTo(session);
    world.server.user = null;
    add(session, "a");
    await advance(2_000);
    session.detach();
    first.leave();
    await advance(5_000);
    expect(asksOnUnload()).toBe(true);
    const second = await enter();
    expect([second.session() === session, asksOnUnload()]).toEqual([true, true]);
    keepCanvas(null);
    expect([asksOnUnload(), keptCanvas(), session.unsaved, handlers.get("beforeunload")?.size ?? 0]).toEqual([false, null, false, 0]);
  });

  test("画布出错停用后不拦：那一刻的内容本来就不保存", async () => {
    world.server.put(blank());
    const session = (await enter()).session();
    world.server.user = null;
    add(session, "a");
    await advance(2_000);
    session.crash();
    expect(asksOnUnload()).toBe(false);
  });
});

describe("点站内链接", () => {
  const link = (extra: object = {}) => ({ target: "", pathname: "/history", hasAttribute: () => false, ...extra });
  const click = (on: object | null, extra: object = {}) => { const done: string[] = []; handlers.get("click")?.forEach((run) => run({ target: new FakeElement(on), ctrlKey: false, metaKey: false, shiftKey: false, preventDefault: () => done.push("留下"), stopPropagation: () => done.push("不再传"), ...extra })); return done; };

  test("存不上时先问，选取消就留下，选确定就走；都存好了不问", () => {
    const session = { stuck: true };
    const stop = guardLinks(session);
    expect([click(link()), asked.length]).toEqual([["留下", "不再传"], 1]);
    expect(asked[0]).toContain("这些改动就会丢失");
    answer = true;
    expect([click(link()), asked.length]).toEqual([[], 2]);
    session.stuck = false;
    expect([click(link()), asked.length]).toEqual([[], 2]);
    stop();
    session.stuck = true;
    expect([click(link()), asked.length]).toEqual([[], 2]);
  });

  test("不会离开这一页的不问：新标签页、下载、画布自己、按着 Ctrl、不是链接", () => {
    guardLinks({ stuck: true });
    click(link({ target: "_blank" }));
    click(link({ hasAttribute: (name: string) => name === "download" }));
    click(link({ pathname: "/canvas" }));
    click(link(), { ctrlKey: true });
    click(link(), { metaKey: true });
    click(link(), { shiftKey: true });
    click(null);
    expect(asked).toEqual([]);
  });
});

describe("打开", () => {
  test("读不到就一直重试并说明，不当成空画布；读到后打开", async () => {
    world.server.put(blank("a"));
    world.server.before = () => "drop";
    const page = await enter();
    await advance(5_000);
    expect([page.opener.get().opened, page.opener.get().problem]).toEqual([null, "连不上服务器，正在重试…"]);
    world.server.before = () => undefined;
    await advance(12_000);
    expect([page.session().store.page().nodes.length, page.opener.get().problem]).toEqual([1, ""]);
  });

  test("没有登录时告诉外壳；别的标签页换过账号时，以读到的画布为准，也让页头跟上", async () => {
    world.server.user = null;
    const signedOut = await enter();
    expect(signedOut.shell.told).toBe(1);
    signedOut.leave();
    world.server.user = "u2";
    const other = await enter("u1");
    expect([other.session().ownerId, other.session().refusal, other.shell.told]).toEqual(["u2", null, 1]);
    const same = await enter("u2");
    expect(same.shell.told).toBe(0);
  });

  test("读取途中就离开了：读到的不再打开，也不再重试", async () => {
    world.server.put(blank());
    world.server.before = () => "drop";
    const page = await enter();
    page.leave();
    const { length } = world.server.calls;
    world.server.before = () => undefined;
    await advance(60_000);
    expect([page.opener.get().opened, world.server.calls.length, keptCanvas()]).toEqual([null, length, null]);
    world.server.before = async () => { await sleep(3_000); }; // 请求正在路上时离开
    const slow = await enter();
    slow.leave();
    await advance(10_000);
    expect([slow.opener.get().opened, keptCanvas()]).toEqual([null, null]);
  });

  test("上次的已经存好：回来重新读最新的", async () => {
    world.server.put(blank("a"));
    const first = await enter();
    const session = first.session();
    first.leave();
    world.server.put(blank("a", "b"));
    const second = await enter();
    expect([second.session() === session, second.session().store.page().nodes.length]).toEqual([false, 2]);
  });

  test("上次的还没存完，回来时已经换成别人登录：不接着存", async () => {
    world.server.put(blank());
    const first = await enter();
    world.server.user = null;
    add(first.session(), "a");
    await advance(2_000);
    first.leave();
    world.server.user = "u2";
    const second = await enter("u2");
    expect([second.session() === first.session(), second.session().get().save.state]).toEqual([true, "otherAccount"]);
  });
});

describe("放弃重来", () => {
  test("打不开的：用打开时读到的版本，别处已经存过新的就由用户选", async () => {
    world.server.put({ document: {} }, null);
    const [mine, theirs] = [await enter(), await openTab().catch((caught: Error) => caught.message)];
    expect([mine.reason(), theirs, keptCanvas()]).toEqual(["old", "old", null]);
    world.server.put(blank("fresh"));
    mine.opener.startOver();
    const session = mine.session();
    attachTo(session);
    expect(keptCanvas() === session).toBe(true);
    add(session, "a");
    await advance(2_000);
    expect([session.get().save.state, stored().pages[0].nodes[0].id, asksOnUnload()]).toEqual(["conflict", "fresh", true]);
  });

  test("一打开就出错的：旧的那份不再保存、不再查任务，新的从空白开始", async () => {
    world.server.put(snapshotOf(waitingPage()));
    const page = await enter();
    const crashed = page.session();
    crashed.crash();
    page.opener.startOver();
    expect([page.session() === crashed, page.session().store.page().nodes.length, page.session().refusal]).toEqual([false, 0, null]);
    add(page.session(), "a");
    await advance(2_000);
    expect(stored().pages.map((item) => item.nodes.length)).toEqual([1]);
  });

  test("重新读取：这里没保存的不要了；还没读到时不能“放弃重来”", async () => {
    world.server.put(blank("a"));
    const page = await enter();
    const old = page.session();
    old.checkAccount("u2");
    add(old, "b");
    page.opener.reopen();
    expect([keptCanvas(), old.unsaved]).toEqual([null, false]); // 不等新的读到，旧的马上停用
    page.opener.startOver();
    expect(page.opener.get().opened as OpenedCanvas | null).toBeNull();
    await advance(200);
    expect([page.session().store.page().nodes.length, old.unsaved, asksOnUnload()]).toEqual([1, false, false]);
  });
});

test("打不开时说清楚原因，不显示服务器内部的报错；说了会重试，就真的会", async () => {
  world.server.put(blank("a"));
  const failures: Array<[Response | "drop", string]> = [
    [new Response(JSON.stringify({ error: "SQLITE_BUSY: database is locked" }), { status: 500 }), "服务器出错了，正在重试…"],
    [new Response("<html>Bad Gateway</html>", { status: 502 }), "网站暂时没有答复，可能正在重启，正在重试…"],
    [new Response(JSON.stringify({ error: "Forbidden" }), { status: 403 }), "服务器没有接受这次请求（403），正在重试…"],
    [new Response(JSON.stringify({ error: "账号已停用" }), { status: 403 }), "账号已停用，正在重试…"],
    ["drop", "连不上服务器，正在重试…"],
  ];
  for (const [failure, shown] of failures) {
    world.server.before = () => failure;
    const { leave, opener, session } = await enter();
    expect(opener.get()).toEqual({ opened: null, problem: shown });
    world.server.before = () => undefined;
    await advance(10_000);
    expect(session().store.page().nodes.length).toBe(1);
    leave();
  }
});
