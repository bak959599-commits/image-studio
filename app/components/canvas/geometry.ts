import type { CanvasNode, CanvasPage } from "./document";

export interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

/** 选中的分组框，标题放大几倍。画布缩得很小时，标题在屏幕上也不小于原来的八成，否则手指点不准，还会被角上的控制点盖住 */
export const frameTitleScale = (zoom: number): number => Math.max(1, 0.8 / zoom);

/** 在页面上的位置，不管在不在分组框里 */
export function pageBox(page: CanvasPage, node: CanvasNode): Box {
  const parent = node.parentId ? page.nodes.find((item) => item.id === node.parentId) : undefined;
  return { x: node.x + (parent?.x ?? 0), y: node.y + (parent?.y ?? 0), width: node.width, height: node.height };
}

export function unionBox(boxes: Box[]): Box | null {
  if (boxes.length === 0) {
    return null;
  }
  // 不用 Math.min(...)：节点很多时参数个数会超出上限
  let [left, top, right, bottom] = [Infinity, Infinity, -Infinity, -Infinity];
  for (const { height, width, x, y } of boxes) {
    left = Math.min(left, x);
    top = Math.min(top, y);
    right = Math.max(right, x + width);
    bottom = Math.max(bottom, y + height);
  }
  return { x: left, y: top, width: right - left, height: bottom - top };
}

export function centerInside(box: Box, outer: Box): boolean {
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  return x >= outer.x && x <= outer.x + outer.width && y >= outer.y && y <= outer.y + outer.height;
}

export interface SnapGuide {
  axis: "x" | "y";
  /** 对齐线的位置 */
  at: number;
  from: number;
  to: number;
}

const snapPoints = [0, 0.5, 1];

function snapAxis(moving: Box, others: Box[], axis: "x" | "y", threshold: number): { offset: number; guide: SnapGuide } | null {
  const [start, size, crossStart, crossSize] =
    axis === "x" ? (["x", "width", "y", "height"] as const) : (["y", "height", "x", "width"] as const);
  let best: { offset: number; at: number; other: Box } | null = null;
  for (const other of others) {
    for (const otherPoint of snapPoints) {
      const at = other[start] + other[size] * otherPoint;
      for (const point of snapPoints) {
        const offset = at - (moving[start] + moving[size] * point);
        if (Math.abs(offset) <= threshold && (!best || Math.abs(offset) < Math.abs(best.offset))) {
          best = { offset, at, other };
        }
      }
    }
  }
  return (
    best && {
      offset: best.offset,
      guide: {
        axis,
        at: best.at,
        from: Math.min(moving[crossStart], best.other[crossStart]),
        to: Math.max(moving[crossStart] + moving[crossSize], best.other[crossStart] + best.other[crossSize]),
      },
    }
  );
}

/** 拖动时向附近节点的边和中线对齐。threshold 是页面上的距离，要随缩放换算 */
export function snapToOthers(moving: Box, others: Box[], threshold: number): { dx: number; dy: number; guides: SnapGuide[] } {
  const x = snapAxis(moving, others, "x", threshold);
  const y = snapAxis(moving, others, "y", threshold);
  return { dx: x?.offset ?? 0, dy: y?.offset ?? 0, guides: [x, y].flatMap((result) => (result ? [result.guide] : [])) };
}
