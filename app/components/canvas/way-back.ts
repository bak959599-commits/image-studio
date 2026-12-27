import type { CanvasViewport } from "./document";

export interface Place {
  pageId: string;
  view: CanvasViewport;
}

const isSame = (left: CanvasViewport, right: CanvasViewport): boolean =>
  Math.abs(left.x - right.x) < 1 && Math.abs(left.y - right.y) < 1 && Math.abs(left.zoom - right.zoom) < 0.001;

/**
 * 视角为一次生成移到了 target，这次生成又被收回时，用返回的函数回到原处 from。
 * 答复可能很慢：用户已经换了页，或自己动过视角，就留在用户现在看的地方。
 * arrived 在移动的动画走完时完成；动画被用户打断时，不完成或停在别处，都不会回去。
 */
export function wayBack(from: Place, target: CanvasViewport, arrived: Promise<unknown>, now: () => Place | null, go: (view: CanvasViewport) => void): () => void {
  return () => void arrived.then(() => {
    const place = now();
    if (place && place.pageId === from.pageId && isSame(place.view, target)) {
      go(from.view);
    }
  });
}
