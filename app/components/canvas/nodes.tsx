"use client";

/* eslint-disable @next/next/no-img-element */
import { Handle, NodeResizeControl, NodeResizer, Position, ResizeControlVariant, useViewportStore, ViewportPortal } from "@xyflow/react";
import type { Node, NodeProps, NodeTypes } from "@xyflow/react";
import clsx from "clsx";
import { ExternalLink, Lock } from "lucide-react";
import { memo, useState } from "react";
import type { ReactNode } from "react";
import { ModelName } from "@/components/tone";
import { fullTitle, repeatsTitle } from "@/lib/conversation-title";
import { useCanvasView } from "./canvas-context";
import { taskSizeLabel } from "./document";
import type { CanvasNode, FrameNode, ImageNode, NoteNode, SlotNode, TaskNode, TaskNodeStatus } from "./document";
import { frameTitleScale } from "./geometry";
import type { Box } from "./geometry";
import { changeNode, changePage } from "./operations";

/** 库里的节点只带画布内容里的那一个对象，内容没变时对象也不变，节点就不会重新渲染 */
export type FlowNode = Node<{ node: CanvasNode }, CanvasNode["kind"]>;

type Props = NodeProps<FlowNode>;

const nodeStatusLabels: Record<TaskNodeStatus, string> = {
  draft: "示例流程",
  running: "生成中",
  succeeded: "已完成",
  failed: "失败",
  canceled: "已停止",
};

function concise(value: string, limit: number): string {
  const trimmed = value.trim();
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}...` : trimmed;
}

/** 左右两侧的连接点，和锁定标记 */
function Connectable({ children, locked }: { children: ReactNode; locked?: boolean }) {
  return (
    <>
      <Handle type="target" position={Position.Left} />
      {children}
      {locked ? <span className="canvas-node-lock" title="已锁定"><Lock size={13} aria-label="已锁定" /></span> : null}
      <Handle type="source" position={Position.Right} />
    </>
  );
}

const ImageCard = memo(function ImageCard({ data, selected }: Props) {
  const node = data.node as ImageNode;
  const [missingUrl, setMissingUrl] = useState("");
  return (
    <Connectable locked={node.locked}>
      <NodeResizer isVisible={selected && !node.locked} keepAspectRatio minWidth={60} minHeight={60} />
      {missingUrl === node.url ? (
        <div className="canvas-image-missing">图片已被删除或暂时打不开</div>
      ) : (
        // draggable={false}：否则浏览器会开始拖动图片本身，节点的拖动随之中断
        <img className="canvas-image" src={node.url} alt={concise(node.prompt, 80)} draggable={false} loading="lazy" decoding="async" onError={() => setMissingUrl(node.url)} />
      )}
      {node.origin === "source" ? <span className="canvas-image-badge">上传图</span> : null}
      {selected && missingUrl !== node.url ? (
        <a className="canvas-image-open nodrag" href={node.url} target="_blank" rel="noopener noreferrer" title="打开原图" aria-label="打开原图">
          <ExternalLink size={14} aria-hidden="true" />
        </a>
      ) : null}
    </Connectable>
  );
});

const TaskCard = memo(function TaskCard({ data }: Props) {
  const node = data.node as TaskNode;
  // 标题已经是提示词的开头时，把位置留给两行标题；完整内容在右侧的节点详情里
  const titleIsPrompt = repeatsTitle(fullTitle(node.title, [node.prompt]), node.prompt);
  return (
    <Connectable locked={node.locked}>
      <div className={clsx("canvas-workflow-node", node.status)}>
        <div className="canvas-workflow-node-head">
          <span data-mode={node.mode}>{node.mode === "image_to_image" ? "图生图工作流" : "文生图工作流"}</span>
          <strong>{nodeStatusLabels[node.status]}</strong>
        </div>
        <h3>{node.title}</h3>
        {titleIsPrompt ? null : <p>{concise(node.prompt, 135) || "未填写 Prompt"}</p>}
        <div className="canvas-workflow-node-meta">
          <span>参考图 {node.referenceCount}</span>
          <span>结果 {node.outputCount}</span>
          <span>{taskSizeLabel(node.size, node.resolution)}</span>
          {node.modelName ? <span><ModelName name={node.modelName} /></span> : null}
          {node.branchCount > 0 ? <span>分支 {node.branchCount}</span> : null}
        </div>
        <small>{node.error ? concise(node.error, 88) : "选中本节点会把右侧结果作为下一步输入；只用单张图时直接选中那张结果。"}</small>
      </div>
    </Connectable>
  );
});

const SlotCard = memo(function SlotCard({ data }: Props) {
  const node = data.node as SlotNode;
  const mark = node.status === "loading" ? "" : node.status;
  return (
    <Connectable locked={node.locked}>
      <div className={clsx("canvas-generation-placeholder", node.status)}>
        <div className="canvas-generation-placeholder-inner">
          <div className={clsx("canvas-generation-placeholder-mark", mark)} aria-hidden="true" />
          <strong>{node.status === "failed" ? "生成失败" : node.status === "draft" ? "结果位置" : "正在生成"}</strong>
          <span>{node.label}</span>
          <small>{node.status === "failed" ? concise(node.error || "生成失败", 54) : node.status === "draft" ? "提交任务后，生成结果会落在这里" : "结果会自动替换这个占位图"}</small>
        </div>
      </div>
    </Connectable>
  );
});

/** 改文字：先记在本地，改完才写进画布，一次修改只占一步撤销 */
function useTextEditing<T extends NoteNode | FrameNode>(node: T, read: (node: T) => string, write: (node: T, text: string) => T) {
  const { editingId, session, setEditingId } = useCanvasView();
  const editing = editingId === node.id && !node.locked;
  const finish = (text: string): void => {
    setEditingId(null);
    if (text !== read(node)) {
      session.store.edit((pages) => changePage(pages, session.store.page().id, (page) => changeNode<T>(page, node.id, (item) => write(item, text))));
    }
  };
  return { editing, start: () => setEditingId(node.id), finish, cancel: () => setEditingId(null) };
}

const maxNoteLength = 4000;

const NoteCard = memo(function NoteCard({ data, selected }: Props) {
  const node = data.node as NoteNode;
  const { cancel, editing, finish, start } = useTextEditing(node, (item) => item.text, (item, text) => ({ ...item, text }));
  return (
    <Connectable locked={node.locked}>
      <NodeResizer isVisible={selected && !node.locked} minWidth={120} minHeight={64} />
      <div className="canvas-note" onDoubleClick={start}>
        {editing ? (
          <textarea
            className="nodrag nowheel nopan"
            defaultValue={node.text}
            autoFocus
            maxLength={maxNoteLength}
            aria-label="便签内容"
            onFocus={(event) => event.target.select()}
            onBlur={(event) => finish(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape") {
                event.stopPropagation();
                event.currentTarget.value = node.text; // 输入框消失时还会触发一次 onBlur
                cancel();
              }
            }}
          />
        ) : (
          <p>{node.text || "双击写点什么"}</p>
        )}
      </div>
    </Connectable>
  );
});

const leastFrame = { minWidth: 160, minHeight: 120 };
const frameSides = ["top", "right", "bottom", "left"] as const;

/** 分组框垫在节点下面的那层：底色，和选中时能拉动的四条边 */
export function FrameBase({ box, resizable }: { box: Box; resizable: boolean }) {
  return (
    <div className="canvas-frame" style={{ width: box.width, height: box.height, transform: `translate(${box.x}px, ${box.y}px)` }}>
      {resizable ? frameSides.map((side) => <NodeResizeControl key={side} className="nopan" variant={ResizeControlVariant.Line} position={side} {...leastFrame} />) : null}
    </div>
  );
}

/**
 * 分组框分成两层：标题、选中时的蓝边和四角的控制点在节点上面，底色和能拉动的四条边垫在所有节点下面，见 canvas.css。
 * 标题被节点盖住的话，就没法改名和拖动了；四条边反过来，盖住节点的连接点时，想拉线会变成改框的大小。
 * 库里一个节点只能整个在上或在下，所以下面那层单独画。
 */
const FrameCard = memo(function FrameCard({ data, height, positionAbsoluteX, positionAbsoluteY, selected, width }: Props) {
  const node = data.node as FrameNode;
  const { cancel, editing, finish, start } = useTextEditing(node, (item) => item.title, (item, title) => ({ ...item, title: title.trim() || item.title }));
  const scale = useViewportStore(({ transform }) => (selected ? frameTitleScale(transform[2]) : 1));
  const box = { x: positionAbsoluteX, y: positionAbsoluteY, width: width ?? node.width, height: height ?? node.height };
  const resizable = selected && !node.locked;
  // 屏幕上不到 40 像素宽时，四角会盖满标题，手指拖标题会变成改大小。按存下的宽度算：拖着一角把框拉窄的途中，这个角不能消失
  const hasCorners = useViewportStore(({ transform }) => resizable && node.width * transform[2] >= 40);
  return (
    <>
      <NodeResizer isVisible={hasCorners} {...leastFrame} lineStyle={{ display: "none" }} />
      <ViewportPortal>
        <FrameBase box={box} resizable={resizable} />
      </ViewportPortal>
      <header
        className="canvas-frame-title"
        style={scale > 1 ? { maxWidth: `${100 / scale}%`, transform: `scale(${scale})` } : undefined}
        onDoubleClick={start}
        title="拖动标题移动整组，双击改名"
      >
        {editing ? (
          <input
            className="nodrag"
            defaultValue={node.title}
            autoFocus
            maxLength={40}
            aria-label="分组名称"
            onFocus={(event) => event.target.select()}
            onBlur={(event) => finish(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                event.currentTarget.blur();
              }
              if (event.key === "Escape") {
                event.stopPropagation();
                event.currentTarget.value = node.title;
                cancel();
              }
            }}
          />
        ) : (
          <strong>{node.title}</strong>
        )}
        {node.locked ? <Lock size={13} aria-label="已锁定" /> : null}
      </header>
    </>
  );
});

// 必须定义在组件外面：每次渲染都新建会让所有节点重新挂载
export const nodeTypes: NodeTypes = { image: ImageCard, task: TaskCard, slot: SlotCard, note: NoteCard, frame: FrameCard };
