import type { Pages } from "./operations";

/** 每个任务在画布上有几个放图的位置（已经放了图的，和还在等的）；只剩任务节点时是 0 */
function placesByTask(pages: Pages): Map<string, number> {
  const places = new Map<string, number>();
  for (const node of pages.flatMap((page) => page.nodes)) {
    const taskId = "taskId" in node ? node.taskId : null;
    if (taskId) {
      const isPlace = node.kind === "image" || (node.kind === "slot" && node.status === "loading");
      places.set(taskId, (places.get(taskId) ?? 0) + (isPlace ? 1 : 0));
    }
  }
  return places;
}

/** needed 里还在 local 上的任务，有哪些在 latest 里没有，或放图的位置比 local 少：换成 latest 会丢掉它们的图 */
export function tasksLosingPlaces(local: Pages, latest: Pages, needed: Iterable<string>): Set<string> {
  const here = placesByTask(local);
  const there = placesByTask(latest);
  return new Set(Array.from(needed).filter((taskId) => here.has(taskId) && (there.get(taskId) ?? -1) < (here.get(taskId) ?? 0)));
}

/**
 * 保存时发现别处存过更新的内容，能不能不问用户就换成那一份。要同时满足：
 * 1. 用户没有动过：现在的内容，和“上次保存的内容加上任务自己带来的变化”（untouched）完全一样。发起生成也算动过；
 * 2. needed 里的任务（上次保存后有了结果的，和本页发起的），只要还在这里的画布上，在那一份里也要有，
 *    而且放图的位置不比这里少：换过去以后能重新接上，不会丢掉刚生成的图。
 */
export function canTakeLatest(input: { untouched: Pages; local: Pages; latest: Pages; needed: Iterable<string> }): boolean {
  if (input.untouched !== input.local && JSON.stringify(input.untouched) !== JSON.stringify(input.local)) {
    return false;
  }
  return tasksLosingPlaces(input.local, input.latest, input.needed).size === 0;
}
