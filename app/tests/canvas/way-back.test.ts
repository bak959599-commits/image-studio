import { expect, test } from "bun:test";
import type { CanvasViewport } from "../../components/canvas/document";
import { wayBack } from "../../components/canvas/way-back";
import type { Place } from "../../components/canvas/way-back";

const before: Place = { pageId: "p1", view: { x: 10, y: 20, zoom: 1 } };
const target: CanvasViewport = { x: -300, y: 40, zoom: 0.8 };
const turn = () => new Promise((resolve) => setTimeout(resolve, 0));

/** now 是收回时用户在看的地方，返回视角被移到了哪里 */
const goneBackTo = async (now: Place | null, arrived: Promise<unknown> = Promise.resolve()) => {
  const moves: CanvasViewport[] = [];
  wayBack(before, target, arrived, () => now, (view) => moves.push(view))();
  await turn();
  return moves;
};

test("没有动过视角：回到原处；库算出来的小数误差不算动过", async () => {
  expect(await goneBackTo({ pageId: "p1", view: target })).toEqual([before.view]);
  expect(await goneBackTo({ pageId: "p1", view: { x: -300.4, y: 40.3, zoom: 0.80001 } })).toEqual([before.view]);
});

test("换了页、画布已经关掉，或用户自己移过、缩放过：留在用户现在看的地方", async () => {
  expect(await goneBackTo({ pageId: "p2", view: target })).toEqual([]);
  expect(await goneBackTo(null)).toEqual([]);
  for (const change of [{ x: -290 }, { y: 50 }, { zoom: 0.9 }]) {
    expect(await goneBackTo({ pageId: "p1", view: { ...target, ...change } })).toEqual([]);
  }
});

test("移过去的动画还没走完就收回：等走完再看；动画被用户打断就不回去", async () => {
  let arrive = (): void => undefined;
  const arrived = new Promise<void>((resolve) => { arrive = resolve; });
  const now = { pageId: "p1", view: { x: -100, y: 30, zoom: 0.9 } };
  const moves: CanvasViewport[] = [];
  wayBack(before, target, arrived, () => now, (view) => moves.push(view))();
  await turn();
  expect(moves).toEqual([]);
  now.view = target;
  arrive();
  await turn();
  expect(moves).toEqual([before.view]);
  expect(await goneBackTo({ pageId: "p1", view: target }, new Promise(() => undefined))).toEqual([]);
});

test("只在要求时才回去", async () => {
  const moves: CanvasViewport[] = [];
  wayBack(before, target, Promise.resolve(), () => ({ pageId: "p1", view: target }), (view) => moves.push(view));
  await turn();
  expect(moves).toEqual([]);
});
