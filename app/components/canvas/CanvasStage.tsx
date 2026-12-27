"use client";

import "@xyflow/react/base.css";
import "./canvas.css";
import { Background, MiniMap, Position, ReactFlow, SelectionMode, ViewportPortal } from "@xyflow/react";
import type { AriaLabelConfig, Connection, NodeChangeset, NodeHandle } from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { MouseEvent as ReactMouseEvent } from "react";
import { canvasFocus } from "./canvas-keys";
import type { CanvasCommands } from "./commands";
import { fitOptions } from "./commands";
import { zoomRange } from "./document";
import type { CanvasNode, CanvasPage } from "./document";
import { edgeTypes, toFlowEdges } from "./flow-edge";
import type { FlowEdge } from "./flow-edge";
import { pageBox, snapToOthers, unionBox } from "./geometry";
import type { Box, SnapGuide } from "./geometry";
import { nodeTypes } from "./nodes";
import type { FlowNode } from "./nodes";
import { changePage, connect, placeNodes, settleIntoFrames } from "./operations";
import { useTouchGestures } from "./use-touch-gestures";

/** select：左键拖动框选（空格、中键、滚轮平移）；pan：左键拖动平移 */
export type PointerMode = "select" | "pan";

const multiSelectKeys = ["Shift", "Control", "Meta"];
const middleButton = [1];
const snapDistance = 6;
const noGuides: SnapGuide[] = [];
const ariaLabels: Partial<AriaLabelConfig> = {
  "node.a11yDescription.default": "按回车或空格选中节点，方向键移动，删除键删除，Esc 取消。",
  "edge.a11yDescription.default": "按回车或空格选中连线，删除键删除，Esc 取消。",
  "node.a11yDescription.ariaLiveMessage": ({ x, y }) => `节点已移动到 ${x}，${y}`,
  "node.a11yDescription.keyboardDisabled": "按回车或空格选中节点，删除键删除，Esc 取消。",
  "controls.ariaLabel": "画布控制",
  "controls.zoomIn.ariaLabel": "放大",
  "controls.zoomOut.ariaLabel": "缩小",
  "controls.fitView.ariaLabel": "适配画布",
  "controls.interactive.ariaLabel": "锁定或解锁画布",
  "handle.ariaLabel": "连接点",
  "minimap.ariaLabel": "小地图",
};
/** 小地图里各种节点的颜色，在 app/palette.css */
const minimapColors: Record<CanvasNode["kind"], string> = { image: "var(--map-image)", task: "var(--accent)", slot: "var(--map-slot)", note: "var(--map-note)", frame: "var(--fill-strong)" };
const minimapColor = (node: FlowNode): string => minimapColors[node.data.node.kind];

/** 与 canvas.css 里连接点的大小一致，否则连线的端点会错开 */
const handleSize = 12;

/**
 * 预先告诉库连接点在哪里，没画出来的节点也算量过了。不给的话，库要先把每个节点都画一次来测量，
 * “只画看得见的”在打开时就不起作用，几百张图会一起下载。
 */
function sideHandles(width: number, height: number): NodeHandle[] {
  const place = { y: (height - handleSize) / 2, width: handleSize, height: handleSize };
  return [
    { type: "target", position: Position.Left, x: -handleSize / 2, ...place },
    { type: "source", position: Position.Right, x: width - handleSize / 2, ...place },
  ];
}

export function toFlowNode(node: CanvasNode, selected: boolean, draft: Partial<Box> | undefined): FlowNode {
  const width = draft?.width ?? node.width;
  const height = draft?.height ?? node.height;
  return {
    id: node.id, type: node.kind, position: { x: draft?.x ?? node.x, y: draft?.y ?? node.y }, width, height, measured: { width, height }, handles: node.kind === "frame" ? [] : sideHandles(width, height),
    parentId: node.parentId, selected, draggable: !node.locked, connectable: node.kind !== "frame",
    zIndex: node.kind === "frame" ? 0 : 1, data: { node },
  };
}

/** 内容、选中和拖动位置都没变的节点沿用上一次的对象，拖一个节点时其余节点不会重新渲染 */
function useFlowNodes(page: CanvasPage, selection: ReadonlySet<string>, draft: ReadonlyMap<string, Partial<Box>> | null): FlowNode[] {
  const cache = useRef(new Map<string, { flow: FlowNode; draft: Partial<Box> | undefined }>());
  return useMemo(() => {
    const next: typeof cache.current = new Map();
    const nodes = page.nodes.map((node) => {
      const selected = selection.has(node.id);
      const box = draft?.get(node.id);
      const known = cache.current.get(node.id);
      const flow = known && known.flow.data.node === node && known.flow.selected === selected && known.draft === box ? known.flow : toFlowNode(node, selected, box);
      next.set(node.id, { flow, draft: box });
      return flow;
    });
    cache.current = next;
    return nodes;
  }, [draft, page.nodes, selection]);
}

interface CanvasStageProps {
  commands: CanvasCommands;
  pointerMode: PointerMode;
  touch: boolean;
  /** 右键菜单：在节点上时先选中它 */
  onMenu: (event: { clientX: number; clientY: number }) => void;
  onEditNode: (nodeId: string) => void;
}

/**
 * 一页画布。父组件用页编号作 key：换页时整个重新挂载，视角和正在进行的手势都从头开始。
 * 外层容器必须有确定的高度，否则画布高度是 0。
 */
export function CanvasStage({ commands, onEditNode, onMenu, pointerMode, touch }: CanvasStageProps) {
  const { store } = commands.session;
  const { edgeId, pageId, pages, selection } = useSyncExternalStore(store.subscribe, store.get, store.get);
  const page = pages.find((item) => item.id === pageId) ?? pages[0];
  const rootRef = useRef<HTMLDivElement | null>(null);
  /** 拖动和改大小过程中的位置只留在这里，松手才写进画布内容：不会不停地保存，一次拖动也只占一步撤销 */
  const [draft, setDraft] = useState<ReadonlyMap<string, Partial<Box>> | null>(null);
  const draftRef = useRef(draft);
  const [guides, setGuides] = useState(noGuides);
  /** 正在框选。库会把框到的节点连着的线也选中，那不是用户要选的，不算 */
  const isMarquee = useRef(false);
  const [initial] = useState(() => store.viewport(page.id));
  const nodes = useFlowNodes(page, selection, draft);
  const edges = useMemo(() => toFlowEdges(page, edgeId), [edgeId, page]);

  useEffect(() => {
    commands.stage = rootRef.current;
    return () => {
      commands.stage = null;
      commands.flow = null;
    };
  }, [commands]);

  const updateDraft = useCallback((next: ReadonlyMap<string, Partial<Box>> | null) => {
    draftRef.current = next;
    setDraft(next);
  }, []);

  const toggleNode = useCallback((nodeId: string) => {
    const next = new Set(store.get().selection);
    if (!next.delete(nodeId)) {
      next.add(nodeId);
    }
    store.select(next);
    navigator.vibrate?.(10);
  }, [store]);

  useTouchGestures(rootRef, {
    getViewport: () => commands.flow?.getViewport() ?? { x: 0, y: 0, zoom: 1 },
    setViewport: (viewport) => void commands.flow?.setViewport(viewport),
    minZoom: zoomRange.min,
    maxZoom: zoomRange.max,
    onLongPress: toggleNode,
  });

  /** 拖动中的整块内容向附近的节点对齐 */
  function snap(moved: Map<string, Partial<Box>>): SnapGuide[] {
    if (touch) {
      return noGuides;
    }
    const placed = placeNodes(page, moved);
    const box = unionBox(placed.nodes.filter((node) => moved.has(node.id)).map((node) => pageBox(placed, node)));
    const ownFrames = new Set(page.nodes.flatMap((node) => (moved.has(node.id) && node.parentId ? [node.parentId] : [])));
    const others = page.nodes.filter((node) => !moved.has(node.id) && !ownFrames.has(node.id) && !(node.parentId && moved.has(node.parentId)));
    if (!box || others.length === 0) {
      return noGuides;
    }
    const result = snapToOthers(box, others.map((node) => pageBox(page, node)), snapDistance / (commands.flow?.getZoom() ?? 1));
    for (const [id, position] of moved) {
      moved.set(id, { ...position, x: (position.x ?? 0) + result.dx, y: (position.y ?? 0) + result.dy });
    }
    return result.guides;
  }

  function handleNodesChange(changes: NodeChangeset<FlowNode>): void {
    const picks = changes.getByType("select");
    if (picks.length > 0) {
      const next = new Set(store.get().selection);
      picks.forEach(({ id, selected }) => (selected ? next.add(id) : next.delete(id)));
      store.select(next, store.get().edgeId); // 选中的线由 onEdgesChange 管
    }

    const moves = changes.getByType("position").filter((change) => change.position);
    const sizes = changes.getByType("dimensions").filter((change) => change.resizing !== undefined); // 其余是库自己量出来的大小
    if (moves.length + sizes.length === 0) {
      return;
    }
    const resizing = sizes.length > 0 || Boolean(draftRef.current && [...draftRef.current.values()].some((box) => box.width !== undefined));
    const next = new Map(draftRef.current ?? []);
    for (const { id, position } of moves) {
      next.set(id, { ...next.get(id), ...position });
    }
    for (const { dimensions, id } of sizes) {
      next.set(id, { ...next.get(id), ...dimensions });
    }
    const dragging = moves.some((change) => change.dragging) || sizes.some((change) => change.resizing);
    const byPointer = dragging || draftRef.current !== null; // 方向键移动时不吸附，否则走不动
    const found = !resizing && byPointer ? snap(next) : noGuides;
    if (dragging) {
      updateDraft(next);
      setGuides(found);
      return;
    }
    updateDraft(null);
    setGuides(noGuides);
    store.edit((current) =>
      changePage(current, page.id, (item) => {
        const placed = placeNodes(item, next);
        return resizing || placed === item ? placed : settleIntoFrames(placed, next.keys());
      }),
    );
  }

  function openMenu(event: ReactMouseEvent | MouseEvent, nodeId?: string): void {
    event.preventDefault();
    if (touch) {
      return; // 触摸长按用来多选，操作在下方的工具条里
    }
    if (nodeId && !store.get().selection.has(nodeId)) {
      store.select([nodeId]);
    }
    onMenu({ clientX: event.clientX, clientY: event.clientY });
  }

  const selecting = pointerMode === "select";
  const hasFocus = useSyncExternalStore(canvasFocus.subscribe, canvasFocus.get, () => false);
  return (
    <div
      ref={rootRef}
      className={selection.size > 1 ? "canvas-flow multiple" : "canvas-flow"}
      tabIndex={-1}
      onPointerDownCapture={() => {
        isMarquee.current = false; // 上一次框选被系统打断时，不会有结束的通知
      }}
      onPointerDown={(event) => {
        if (!(event.target as Element).closest("input, textarea, a, .react-flow__node")) {
          rootRef.current?.focus({ preventScroll: true }); // 点空白处也算到了画布里，快捷键才有效
        }
      }}
    >
      <ReactFlow<FlowNode, FlowEdge>
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        onNodesChange={handleNodesChange}
        onEdgesChange={(changes) => {
          for (const { id, selected } of changes.getByType("select")) {
            if (selected ? !isMarquee.current : store.get().edgeId === id) {
              store.selectEdge(selected ? id : null);
            }
          }
        }}
        onSelectionStart={() => {
          isMarquee.current = true;
        }}
        onSelectionEnd={() => {
          isMarquee.current = false;
        }}
        onConnect={({ source, target }: Connection) => store.edit((current) => changePage(current, page.id, (item) => connect(item, source, target)))}
        onNodeClick={(event, node) => {
          // 库在点已选中的节点时什么也不做：从多选里点一个要变成单选；再点一次刚生成好的图，才算选它作参考
          if (store.get().selection.has(node.id) && !event.shiftKey && !event.ctrlKey && !event.metaKey) {
            store.select([node.id]);
          }
        }}
        onNodeDoubleClick={(_event, node) => {
          if (node.type === "note" || node.type === "frame") {
            onEditNode(node.id);
          }
        }}
        onNodeContextMenu={(event, node) => openMenu(event, node.id)}
        onSelectionContextMenu={(event) => openMenu(event)}
        onPaneContextMenu={(event) => {
          store.select([]);
          openMenu(event);
        }}
        onInit={(flow) => {
          commands.flow = flow;
          if (initial) {
            void flow.setCenter(initial.x, initial.y, { zoom: initial.zoom });
          }
        }}
        onMoveEnd={(_event, { zoom }) => store.rememberViewport(page.id, { ...commands.center(), zoom })}
        fitView={!initial && page.nodes.length > 0}
        fitViewOptions={fitOptions()}
        minZoom={zoomRange.min}
        maxZoom={zoomRange.max}
        // Shift 默认是“按住框选”，会让 Shift+点击不能多选；框选由指针模式控制
        selectionKeyCode={null}
        multiSelectionKeyCode={multiSelectKeys}
        deleteKeyCode={null}
        panActivationKeyCode={hasFocus ? "Space" : null}
        selectionOnDrag={selecting}
        // 只有 false 才能在触摸屏上框选；传鼠标按键数组时，触摸仍然是平移
        panOnDrag={selecting ? (touch ? false : middleButton) : true}
        selectionMode={SelectionMode.Partial}
        panOnScroll
        zoomOnDoubleClick={false}
        connectionRadius={36}
        nodeDragThreshold={touch ? 6 : 2}
        elevateNodesOnSelect={false}
        onlyRenderVisibleElements
        // 不写的话会跟随系统深色模式变黑，而网站只有浅色
        forceColorMode="light"
        attributionPosition={touch ? "top-right" : "bottom-right"} // 触摸设备屏幕窄，右下角会被工具条压住；那里没有小地图
        ariaLabelConfig={ariaLabels}
      >
        <Background gap={24} />
        {touch ? null : <MiniMap<FlowNode> pannable zoomable nodeColor={minimapColor} position="top-right" />}
        <ViewportPortal>
          {guides.map(({ at, axis, from, to }) => (
            <div key={axis} className={`canvas-guide ${axis}`} style={axis === "x" ? { left: at, top: from, height: to - from } : { left: from, top: at, width: to - from }} />
          ))}
        </ViewportPortal>
      </ReactFlow>
    </div>
  );
}
