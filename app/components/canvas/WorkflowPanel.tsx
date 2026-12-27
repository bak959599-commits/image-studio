"use client";

/* eslint-disable @next/next/no-img-element */
import { AlertTriangle, CheckCircle2, CopyPlus, GitBranch, ImagePlus, ListChecks, Loader2, Network, Repeat2, RotateCcw, XCircle } from "lucide-react";
import clsx from "clsx";
import { useState } from "react";
import { ActionMessage } from "@/components/action-feedback";
import { progressStageLabels, statusLabels } from "@/components/client-api";
import { NodeDuration, TaskTime } from "@/components/TaskTime";
import { ModelName } from "@/components/tone";
import { ClampText } from "@/components/ui/ClampText";
import { fullTitle, repeatsTitle } from "@/lib/conversation-title";
import type { PublicTask } from "@/lib/types";
import { taskSizeLabel } from "./document";
import type { TaskNodeStatus } from "./document";
import { ConfirmButton, ignoreHeldKey } from "./guarded-click";
import type { CanvasOverview, CanvasReference, SelectedTask } from "./references";

const taskStatusLabels: Record<TaskNodeStatus, string> = { draft: "示例", running: "生成中", succeeded: "完成", failed: "失败", canceled: "已停止" };

function ReferenceSection({ empty, onSelect, references, title }: { title: string; empty: string; references: CanvasReference[]; onSelect: (reference: CanvasReference) => void }) {
  return (
    <div className="canvas-node-reference-section">
      <div>
        <strong>{title}</strong>
        <span>{references.length} 张</span>
      </div>
      {references.length === 0 ? (
        <p>{empty}</p>
      ) : (
        <div className="canvas-node-reference-grid">
          {references.map((reference, index) => (
            <button key={reference.nodeId} type="button" onClick={() => onSelect(reference)}>
              <img src={reference.url} alt={reference.name} />
              <span>{index + 1}</span>
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

interface WorkflowPanelProps {
  overview: CanvasOverview;
  task: SelectedTask | null;
  /** 选中的参考图，两张以上时可以对比 */
  references: CanvasReference[];
  busy: boolean;
  /** 现在不能生成的原因 */
  refusal: string | null;
  onReuse: (task: SelectedTask) => void;
  onBranch: (task: SelectedTask) => void;
  onRerun: (task: SelectedTask) => void;
  onUseOnly: (reference: CanvasReference) => void;
}

export function WorkflowPanel({ busy, onBranch, onRerun, onReuse, onUseOnly, overview, references, refusal, task }: WorkflowPanelProps) {
  return (
    <div className="canvas-workflow-card">
      <div className="canvas-panel-title">
        <strong>工作流视图</strong>
        <span>{overview.tasks} 个节点</span>
      </div>
      <div className="canvas-workflow-metrics">
        <span><Network size={14} aria-hidden="true" />节点 {overview.tasks}</span>
        <span><ImagePlus size={14} aria-hidden="true" />素材 {overview.sources}</span>
        <span><GitBranch size={14} aria-hidden="true" />结果 {overview.results}</span>
        <span><ListChecks size={14} aria-hidden="true" />关系 {overview.relations}</span>
      </div>

      {task ? (
        <TaskDetails busy={busy} refusal={refusal} task={task} onBranch={onBranch} onRerun={onRerun} onReuse={onReuse} onUseOnly={onUseOnly} />
      ) : (
        <div className="canvas-workflow-empty">
          <Network size={18} aria-hidden="true" />
          <strong>选中任务节点或生成图</strong>
          <p>这里会显示它用了哪些参考图、生成了哪些结果，以及下一步能否重试、分支或复用。</p>
        </div>
      )}

      {references.length > 1 ? (
        <section className="canvas-compare-panel">
          <div className="canvas-panel-title">
            <strong>对比选择</strong>
            <span>{references.length} 张</span>
          </div>
          <p>多张结果会一起作为图生图参考；如果只想沿其中一张继续，点“只用这张”。</p>
          <div className="canvas-compare-grid">
            {references.map((reference, index) => (
              <button key={reference.nodeId} type="button" onClick={() => onUseOnly(reference)}>
                <img src={reference.url} alt={reference.name} />
                <span>只用第 {index + 1} 张</span>
              </button>
            ))}
          </div>
        </section>
      ) : null}
    </div>
  );
}

function TaskDetails({ busy, onBranch, onRerun, onReuse, onUseOnly, refusal, task }: Omit<WorkflowPanelProps, "overview" | "references" | "task"> & { task: SelectedTask }) {
  const { depth, incoming, mode, node, results } = task;
  const [askedId, setAskedId] = useState("");
  /** 可能已经扣过费的，先说明，再点一次才重新生成 */
  const confirming = Boolean(node.unsure) && askedId === node.id;
  const title = fullTitle(node.title, [node.prompt]);
  const disabled = busy || refusal !== null;
  return (
    <section className="canvas-node-inspector">
      <div className="canvas-node-inspector-head">
        <span className={clsx("canvas-task-status", node.status)}>
          {node.status === "running" ? <Loader2 size={13} aria-hidden="true" /> : null}
          {node.status === "failed" ? <AlertTriangle size={13} aria-hidden="true" /> : null}
          {node.status === "succeeded" ? <CheckCircle2 size={13} aria-hidden="true" /> : null}
          {taskStatusLabels[node.status]}
        </span>
        <small data-mode={mode}>{mode === "image_to_image" ? "图生图节点" : "文生图节点"}</small>
      </div>
      <h3><ClampText key={node.id}>{title}</ClampText></h3>
      {repeatsTitle(title, node.prompt) ? null : <p><ClampText key={node.id} lines={4}>{node.prompt}</ClampText></p>}
      {node.error ? <p className="error-text"><ClampText key={`${node.id}-error`} lines={4}>{node.error}</ClampText></p> : null}
      <div className="canvas-node-facts">
        <span>{taskSizeLabel(node.size, node.resolution)}</span>
        <span>{node.quantity} 张</span>
        <span>输入 {incoming.length}</span>
        <span>输出 {results.length}</span>
        <span>层级 {depth}</span>
        {/* 任务结束后会从下面的任务列表里移除，用时留在节点详情里 */}
        {node.taskId && ["succeeded", "failed", "canceled"].includes(node.status) ? <NodeDuration taskId={node.taskId} /> : null}
      </div>
      <div className="canvas-node-actions">
        <button className="button subtle" type="button" onClick={() => onReuse(task)}><CopyPlus size={15} aria-hidden="true" />复用配置</button>
        <button className="button subtle" type="button" onClick={() => onBranch(task)} disabled={results.length === 0}><GitBranch size={15} aria-hidden="true" />基于结果分支</button>
        {confirming ? (
          <ConfirmButton className="button subtle" disabled={disabled} onConfirm={() => onRerun(task)}><Repeat2 size={15} aria-hidden="true" />确认没有生成过，重新生成</ConfirmButton>
        ) : (
          <button className="button subtle" type="button" aria-disabled={disabled} onKeyDown={ignoreHeldKey} onClick={() => (disabled ? undefined : node.unsure ? setAskedId(node.id) : onRerun(task))}>
            <Repeat2 size={15} aria-hidden="true" />重新生成
          </button>
        )}
      </div>
      {refusal ? <p className="error-text">{refusal}</p> : null}
      {confirming ? <p className="error-text">这次提交可能已经成功并扣费。请先看左侧“历史素材”里有没有它的图，确认没有再点一次。</p> : null}
      <ActionMessage anchor="canvas-rerun" />
      <ReferenceSection title="本节点引用" empty="这个节点没有引用外部图片。" references={incoming} onSelect={onUseOnly} />
      <ReferenceSection title="节点结果" empty="结果生成后会在这里形成可继续分支的素材。" references={results} onSelect={onUseOnly} />
    </section>
  );
}

export function TaskPanel({ onStop, tasks, trouble }: { tasks: PublicTask[]; trouble: boolean; onStop: (taskId: string) => void }) {
  return (
    <div className="canvas-task-card">
      <div className="canvas-panel-title">
        <strong>画布任务</strong>
        <span>{tasks.length} 个</span>
      </div>
      {tasks.length === 0 ? (
        <p className="canvas-empty-copy">任务提交后会在这里显示排队、请求、生成、保存状态。</p>
      ) : (
        <div className="canvas-task-list">
          {tasks.map((task) => (
            <article className="canvas-task-item" key={task.id}>
              <div>
                <span className={clsx("canvas-task-status", task.status)}>
                  {trouble ? <RotateCcw size={13} aria-hidden="true" /> : <Loader2 size={13} aria-hidden="true" />}
                  {task.progressStage ? progressStageLabels[task.progressStage] : statusLabels[task.status]}
                </span>
                <TaskTime task={task} />
                <strong><ClampText>{task.prompt}</ClampText></strong>
                {task.modelName ? <small><ModelName name={task.modelName} /></small> : null}
              </div>
              <button type="button" onClick={() => onStop(task.id)} title="停止" aria-label="停止这个任务">
                <XCircle size={15} aria-hidden="true" />
              </button>
            </article>
          ))}
        </div>
      )}
    </div>
  );
}
