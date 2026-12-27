"use client";

import { BaseEdge, getBezierPath, MarkerType, Position } from "@xyflow/react";
import type { Edge, EdgeProps, EdgeTypes } from "@xyflow/react";
import { memo } from "react";
import type { CanvasEdge, CanvasPage } from "./document";
import { pageBox } from "./geometry";
import type { Box } from "./geometry";

/** 从上边或下边接到目标，以及目标有多大 */
type Entry = { side: "top" | "bottom"; width: number; height: number };
export type FlowEdge = Edge<{ kind: CanvasEdge["kind"]; label?: string; entry?: Entry }, "flow">;

const FlowLine = memo(function FlowLine({ data, markerEnd, sourcePosition, sourceX, sourceY, targetPosition, targetX, targetY }: EdgeProps<FlowEdge>) {
  const entry = data?.entry; // targetX、targetY 是左边中点
  const [path, labelX, labelY] = getBezierPath({
    sourceX, sourceY, sourcePosition,
    targetX: targetX + (entry ? entry.width / 2 : 0),
    targetY: targetY + (entry ? (entry.side === "bottom" ? entry.height / 2 : -entry.height / 2) : 0),
    targetPosition: entry ? (entry.side === "bottom" ? Position.Bottom : Position.Top) : targetPosition,
  });
  return <BaseEdge className={`canvas-edge ${data?.kind ?? "relation"}`} path={path} markerEnd={markerEnd} label={data?.label} labelX={labelX} labelY={labelY} interactionWidth={24} />;
});

export const edgeTypes: EdgeTypes = { flow: FlowLine };

// 库把 color 写进箭头的 style，所以可以用样式变量，跟着主题走
const markers = { solid: { type: MarkerType.ArrowClosed, color: "var(--accent)" }, faint: { type: MarkerType.ArrowClosed, color: "var(--faint)" } };

/** 结果排成两列时，接到第二列左边的线会从第一张背后穿过，看起来像两张图相连。这时改从上边或下边接，线走中间的空隙 */
function findEntry(from: Box, to: Box, siblings: Box[]): Entry | undefined {
  const middle = to.y + to.height / 2;
  const blocked = siblings.some((box) => box !== to && box.x + box.width / 2 < to.x && box.x > from.x && box.y < middle && box.y + box.height > middle);
  return blocked ? { side: middle <= from.y + from.height / 2 ? "bottom" : "top", width: to.width, height: to.height } : undefined;
}

/** 随任务产生的线不能单独选中和删除，只有自己连的可以 */
export function toFlowEdges(page: CanvasPage, selectedId: string | null): FlowEdge[] {
  const boxes = new Map(page.nodes.map((node) => [node.id, pageBox(page, node)]));
  const outputs = new Map<string, Box[]>();
  for (const edge of page.edges) {
    const box = edge.kind === "output" || edge.kind === "draft" ? boxes.get(edge.to) : undefined;
    if (box) {
      outputs.set(edge.from, [...(outputs.get(edge.from) ?? []), box]);
    }
  }
  return page.edges.map((edge): FlowEdge => {
    const own = edge.kind === "relation";
    const [from, to] = [boxes.get(edge.from), boxes.get(edge.to)];
    const entry = from && to && outputs.get(edge.from)?.includes(to) ? findEntry(from, to, outputs.get(edge.from) ?? []) : undefined;
    return {
      id: edge.id, type: "flow", ariaLabel: own ? "自己连的关系线" : edge.kind === "reference" ? "参考图到任务的连线" : "任务到结果的连线", source: edge.from, target: edge.to, selected: edge.id === selectedId, selectable: own, focusable: own,
      data: { kind: edge.kind, label: edge.label, entry }, markerEnd: edge.kind === "draft" || own ? markers.faint : markers.solid,
    };
  });
}
