"use client";

// 用户操作的反馈：进行中、成功和错误都显示在所点按钮旁边；能定位到字段时滚动过去并高亮。
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import clsx from "clsx";
import { createActionLock } from "@/components/action-lock";
import { ApiError, errorText } from "@/components/client-api";
import { problemField } from "@/lib/generation-check";
import type { GenerationProblem, ProblemField } from "@/lib/generation-check";

/** 没有固定位置的操作使用，显示为视口内的浮动提示 */
export const pageAnchor = "page";
const successVisibleMs = 8_000;

interface ActionFeedback {
  anchor: string;
  tone: "error" | "success" | "info";
  text: string;
  /** 对应 FeedbackField 的 name */
  field?: string | null;
}

interface FeedbackState {
  feedback: ActionFeedback | null;
  pending: ReadonlySet<string>;
}

/** 问题字段到页面字段的映射；返回 null 表示只在按钮旁显示 */
export type FieldMap = (field: ProblemField) => string | null;

interface PerformOptions {
  pending: string;
  failure: string;
  fields?: FieldMap;
  /**
   * 与别的按钮共用一把锁，不填时每个按钮各用各的。
   * 会话里每张图各有一个“再生成”：第一下提交后页面会滚动，双击的第二下落在另一张图的同名按钮上，各锁各的就挡不住。
   */
  lock?: string;
}

const FeedbackContext = createContext<FeedbackState>({ feedback: null, pending: new Set() });
export const FeedbackProvider = FeedbackContext.Provider;

export function useActionFeedback() {
  const [feedback, setFeedback] = useState<ActionFeedback | null>(null);
  const [pending, setPending] = useState<ReadonlySet<string>>(new Set());
  const [actions] = useState(() => createActionLock());
  const running = useRef(new Set<string>());

  useEffect(() => {
    if (feedback?.tone !== "success") {
      return;
    }
    const timer = window.setTimeout(() => setFeedback((current) => (current === feedback ? null : current)), successVisibleMs);
    return () => window.clearTimeout(timer);
  }, [feedback]);

  // 每次都是新对象：连续两次相同的错误也要重新滚动到字段
  const report = useCallback((next: ActionFeedback | null) => setFeedback(next && { ...next }), []);

  const reportProblem = useCallback(
    (anchor: string, problem: GenerationProblem, fields: FieldMap = (field) => field) =>
      report({ anchor, tone: "error", text: problem.message, field: fields(problem.field) }),
    [report],
  );

  const reportError = useCallback(
    (anchor: string, caught: unknown, failure: string, fields?: FieldMap) => {
      // 定位到哪个字段，看的是原来的说明；显示的文字要换掉数据库、浏览器等的英文原文
      const reason = caught instanceof Error && caught.message ? caught.message : failure;
      const field = problemField(reason, caught instanceof ApiError ? caught.status : undefined);
      report({ anchor, tone: "error", text: errorText(caught, failure), field: field && fields ? fields(field) : null });
    },
    [report],
  );

  /** 执行一次操作并显示过程；action 返回成功后的说明。同一按钮在完成前和刚完成时不会重复执行（双击只算一次） */
  const perform = useCallback(
    async (anchor: string, options: PerformOptions, action: () => Promise<string>): Promise<void> => {
      const lock = options.lock ?? anchor;
      if (!actions.acquire(lock)) {
        return;
      }
      running.current.add(anchor);
      setPending(new Set(running.current));
      report({ anchor, tone: "info", text: options.pending });
      try {
        report({ anchor, tone: "success", text: await action() });
      } catch (caught) {
        reportError(anchor, caught, options.failure, options.fields);
      } finally {
        actions.release(lock);
        running.current.delete(anchor);
        setPending(new Set(running.current));
      }
    },
    [actions, report, reportError],
  );

  const state = useMemo<FeedbackState>(() => ({ feedback, pending }), [feedback, pending]);
  return { perform, report, reportError, reportProblem, state };
}

export function useIsPending(anchor: string): boolean {
  return useContext(FeedbackContext).pending.has(anchor);
}

/** 位于固定在窗口里的区域（例如手机上的会话输入区）：始终可见，滚动只会把结果移走 */
function isPinned(element: HTMLElement): boolean {
  for (let node: HTMLElement | null = element; node; node = node.parentElement) {
    if (["fixed", "sticky"].includes(getComputedStyle(node).position)) {
      return true;
    }
  }
  return false;
}

/** 放在按钮旁边 */
export function ActionMessage({ anchor }: { anchor: string }) {
  const { feedback } = useContext(FeedbackContext);
  const ref = useRef<HTMLDivElement | null>(null);
  const shown = feedback?.anchor === anchor ? feedback : null;

  useEffect(() => {
    if (shown && !shown.field) {
      ref.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [shown]);

  return shown ? (
    <div ref={ref} className={clsx("action-message", shown.tone)} role={shown.tone === "error" ? "alert" : "status"}>
      {shown.text}
    </div>
  ) : null;
}

/** 包住一个可能出错的字段 */
export function FeedbackField({ name, className, children }: { name: string; className?: string; children: ReactNode }) {
  const { feedback } = useContext(FeedbackContext);
  const ref = useRef<HTMLDivElement | null>(null);
  const shown = feedback?.field === name ? feedback : null;

  useEffect(() => {
    const box = ref.current;
    if (!shown || !box) {
      return;
    }
    if (!isPinned(box)) {
      box.scrollIntoView({ block: "center", behavior: "smooth" });
    }
    if (shown.tone === "error") {
      const target = box.querySelector<HTMLElement>("textarea, select, [role='combobox'], input:not([type='file'])") ?? box.querySelector<HTMLElement>("button");
      target?.focus({ preventScroll: true });
    }
  }, [shown]);

  return (
    <div ref={ref} className={clsx("feedback-field", className, shown && `has-${shown.tone}`)}>
      {children}
      {shown ? <p className="feedback-field-message">{shown.text}</p> : null}
    </div>
  );
}

/** 每个页面放一个，显示 pageAnchor 的反馈 */
export function FloatingFeedback() {
  const { feedback } = useContext(FeedbackContext);
  const shown = feedback?.anchor === pageAnchor ? feedback : null;
  return (
    <div className={clsx("toast-line floating-toast", shown?.tone === "error" && "error")} role="status" aria-live="polite">
      {shown?.text}
    </div>
  );
}
