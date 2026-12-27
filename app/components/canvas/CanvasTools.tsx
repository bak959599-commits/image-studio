"use client";

import {
  AlignCenterHorizontal, AlignCenterVertical, AlignEndHorizontal, AlignEndVertical, AlignHorizontalSpaceAround, AlignStartHorizontal,
  AlignStartVertical, AlignVerticalSpaceAround, BoxSelect, BringToFront, ChevronDown, ClipboardPaste, CopyPlus, Download, Frame, Hand, Lock,
  Maximize, Minus, Pencil, Plus, Redo2, SendToBack, StickyNote, Trash2, Undo2, Ungroup, Unlock,
} from "lucide-react";
import type { LucideIcon } from "lucide-react";
import clsx from "clsx";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode, RefObject } from "react";
import type { PointerMode } from "./CanvasStage";
import type { CanvasCommands } from "./commands";
import { maxCanvasPages } from "./document";
import type { CanvasNode, ImageNode } from "./document";
import type { Alignment } from "./operations";

interface Action {
  label: string;
  icon: LucideIcon;
  run: () => void;
  shortcut?: string;
  danger?: boolean;
}

const alignments: Array<{ how: Alignment; label: string; icon: LucideIcon; atLeast: number }> = [
  { how: "left", label: "左对齐", icon: AlignStartVertical, atLeast: 2 },
  { how: "center", label: "左右居中", icon: AlignCenterVertical, atLeast: 2 },
  { how: "right", label: "右对齐", icon: AlignEndVertical, atLeast: 2 },
  { how: "top", label: "上对齐", icon: AlignStartHorizontal, atLeast: 2 },
  { how: "middle", label: "上下居中", icon: AlignCenterHorizontal, atLeast: 2 },
  { how: "bottom", label: "下对齐", icon: AlignEndHorizontal, atLeast: 2 },
  { how: "spread-x", label: "横向等距", icon: AlignHorizontalSpaceAround, atLeast: 3 },
  { how: "spread-y", label: "纵向等距", icon: AlignVerticalSpaceAround, atLeast: 3 },
];

/** 对选中内容能做的操作，浮动工具条和右键菜单共用 */
function selectionActions(commands: CanvasCommands, chosen: CanvasNode[], onDownload: (images: ImageNode[]) => void): Action[] {
  const images = chosen.filter((node): node is ImageNode => node.kind === "image");
  const locked = chosen.every((node) => node.locked);
  return [
    ...(images.length > 0 ? [{ label: images.length > 1 ? `下载 ${images.length} 张图片` : "下载图片", icon: Download, run: () => onDownload(images) }] : []),
    { label: "再制一份", icon: CopyPlus, run: commands.duplicate, shortcut: "Ctrl+D" },
    { label: "放进分组框", icon: Frame, run: () => void commands.addFrame(), shortcut: "Ctrl+G" },
    ...(chosen.some((node) => node.kind === "frame") ? [{ label: "取消分组", icon: Ungroup, run: commands.ungroup, shortcut: "Ctrl+Shift+G" }] : []),
    { label: "移到最前", icon: BringToFront, run: () => commands.reorder("front"), shortcut: "]" },
    { label: "移到最后", icon: SendToBack, run: () => commands.reorder("back"), shortcut: "[" },
    { label: locked ? "解锁" : "锁定位置", icon: locked ? Unlock : Lock, run: () => commands.lock(!locked) },
    { label: "删除", icon: Trash2, run: commands.remove, shortcut: "Delete", danger: true },
  ];
}

function useChosenNodes(commands: CanvasCommands): CanvasNode[] {
  const { store } = commands.session;
  const { selection } = useSyncExternalStore(store.subscribe, store.get, store.get);
  return store.page().nodes.filter((node) => selection.has(node.id));
}

/** 点外面或按 Esc 收起；打开时把焦点放进来，方向键在各项之间移动 */
function useMenu(ref: RefObject<HTMLElement | null>, onClose: () => void): void {
  const close = useRef(onClose);
  useEffect(() => {
    close.current = onClose;
  });
  useEffect(() => {
    const menu = ref.current;
    menu?.querySelector<HTMLElement>("button:not(:disabled)")?.focus({ preventScroll: true });
    const onPointer = (event: PointerEvent): void => {
      const target = event.target as Element;
      if (!menu?.contains(target) && !target.closest("[aria-expanded='true']")) { // 打开它的按钮自己会收起
        close.current();
      }
    };
    const onKey = (event: KeyboardEvent): void => {
      if (event.key === "Escape") {
        event.stopPropagation();
        close.current();
      }
      if (event.target instanceof HTMLInputElement) {
        return; // 正在改页名，方向键留给输入框
      }
      if ((event.key === "ArrowDown" || event.key === "ArrowUp") && menu) {
        event.preventDefault();
        event.stopPropagation();
        const items = Array.from(menu.querySelectorAll<HTMLElement>("button:not(:disabled)"));
        const at = items.indexOf(document.activeElement as HTMLElement);
        items[(at + (event.key === "ArrowDown" ? 1 : -1) + items.length) % items.length]?.focus();
      }
    };
    window.addEventListener("pointerdown", onPointer, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onPointer, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [ref]);
}

interface MenuPlace {
  left: number;
  top: number;
  maxHeight?: number;
}

/**
 * 菜单放在哪里，相对画布区域左上角。靠近边缘时往里收；画布露在窗口里的部分放不下时限制高度，在菜单里面滚动。
 * above：放在 at 的上方（工具条的菜单），放不下时往下让，盖住工具条。
 */
function placeMenu(menu: HTMLElement, at: { x: number; y: number }, above = false): MenuPlace {
  const area = menu.offsetParent?.getBoundingClientRect();
  if (!area) {
    return { left: at.x, top: at.y };
  }
  const header = document.querySelector(".topbar")?.getBoundingClientRect().bottom ?? 0; // 页头贴在窗口顶上时要让开；手机上它会滚走
  const top = Math.max(0, header - area.top) + 8;
  const bottom = Math.min(area.height, window.innerHeight - area.top) - 8;
  const maxHeight = Math.max(bottom - top, 120);
  const height = Math.min(menu.scrollHeight, maxHeight);
  const wanted = above ? at.y - height : at.y;
  return { left: Math.max(8, Math.min(at.x, area.width - menu.offsetWidth - 8)), top: Math.max(top, Math.min(wanted, bottom - height)), maxHeight };
}

function MenuItem({ action, onDone }: { action: Action; onDone: () => void }) {
  const { danger, icon: Icon, label, run, shortcut } = action;
  return (
    <button type="button" role="menuitem" className={clsx(danger && "danger")} onClick={() => { onDone(); run(); }}>
      <Icon size={15} aria-hidden="true" />
      <span>{label}</span>
      {shortcut ? <kbd>{shortcut}</kbd> : null}
    </button>
  );
}

interface CanvasMenuProps {
  commands: CanvasCommands;
  /** 相对画布区域左上角 */
  at: { x: number; y: number };
  onClose: () => void;
  onDownload: (images: ImageNode[]) => void;
  onAddNote: () => void;
}

/** 右键菜单 */
export function CanvasMenu({ at, commands, onAddNote, onClose, onDownload }: CanvasMenuProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [place, setPlace] = useState<MenuPlace>({ left: at.x, top: at.y });
  const chosen = useChosenNodes(commands);
  useMenu(ref, onClose);

  useLayoutEffect(() => {
    if (ref.current) {
      setPlace(placeMenu(ref.current, at));
    }
  }, [at]);

  const paste: Action[] = commands.canPaste ? [{ label: "粘贴", icon: ClipboardPaste, run: () => commands.paste(), shortcut: "Ctrl+V" }] : [];
  const actions: Action[] =
    chosen.length > 0
      ? [{ label: "复制", icon: CopyPlus, run: () => void commands.copy(), shortcut: "Ctrl+C" }, ...paste, ...selectionActions(commands, chosen, onDownload)]
      : [
          ...paste,
          { label: "加便签", icon: StickyNote, run: onAddNote, shortcut: "N" },
          { label: "加分组框", icon: Frame, run: () => void commands.addFrame() },
          { label: "全选", icon: BoxSelect, run: commands.selectAll, shortcut: "Ctrl+A" },
          { label: "适配画布", icon: Maximize, run: commands.fit, shortcut: "Shift+1" },
        ];
  return (
    <div ref={ref} className="canvas-menu nokey" role="menu" aria-label="画布操作" style={place}>
      {actions.map((action) => <MenuItem key={action.label} action={action} onDone={onClose} />)}
    </div>
  );
}

function IconButton({ active, children, disabled, label, onClick }: { active?: boolean; children: ReactNode; disabled?: boolean; label: string; onClick: () => void }) {
  return (
    <button className={clsx("icon-button", active && "active")} type="button" aria-label={label} aria-pressed={active} title={label} disabled={disabled} onClick={onClick}>
      {children}
    </button>
  );
}

/** 选中内容时浮在画布上方的工具条。只选中一条线时只能删除它；和节点一起选中时，“删除”两样都删，其余操作只管节点 */
export function SelectionBar({ commands, onDownload }: { commands: CanvasCommands; onDownload: (images: ImageNode[]) => void }) {
  const chosen = useChosenNodes(commands);
  const { store } = commands.session;
  const { edgeId } = useSyncExternalStore(store.subscribe, store.get, store.get);
  const barRef = useRef<HTMLDivElement | null>(null);
  const [arranging, setArranging] = useState(false);
  if (chosen.length === 0) {
    return edgeId ? (
      <div className="canvas-selection-bar nokey" role="toolbar" aria-label="选中的连线">
        <span className="canvas-line-label">已选 1 条线</span>
        <IconButton label="删除连线（Delete）" onClick={commands.remove}><Trash2 size={16} aria-hidden="true" /></IconButton>
      </div>
    ) : null;
  }
  return (
    <>
      <div ref={barRef} className="canvas-selection-bar nokey" role="toolbar" aria-label="选中的内容">
        <span>已选 {chosen.length} 个{edgeId ? "和 1 条线" : ""}</span>
        {chosen.length > 1 ? (
          <button className="icon-button" type="button" aria-label="对齐和分布" aria-haspopup="menu" aria-expanded={arranging} title="对齐和分布" onClick={() => setArranging((open) => !open)}>
            <AlignStartVertical size={16} aria-hidden="true" />
          </button>
        ) : null}
        {selectionActions(commands, chosen, onDownload).map(({ icon: Icon, label, run, shortcut }) => (
          <IconButton key={label} label={shortcut ? `${label}（${shortcut}）` : label} onClick={run}><Icon size={16} aria-hidden="true" /></IconButton>
        ))}
      </div>
      {/* 不放在工具条里面：那样会被左上角的页切换按钮压住 */}
      {arranging && chosen.length > 1 ? <AlignMenu barRef={barRef} commands={commands} count={chosen.length} onClose={() => setArranging(false)} /> : null}
    </>
  );
}

function AlignMenu({ barRef, commands, count, onClose }: { barRef: RefObject<HTMLElement | null>; commands: CanvasCommands; count: number; onClose: () => void }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [place, setPlace] = useState<MenuPlace>({ left: 0, top: 0 });
  useMenu(ref, onClose);

  useLayoutEffect(() => {
    const menu = ref.current;
    const bar = barRef.current?.getBoundingClientRect();
    const area = menu?.offsetParent?.getBoundingClientRect();
    if (menu && bar && area) {
      setPlace(placeMenu(menu, { x: bar.left - area.left, y: bar.top - area.top - 6 }, true));
    }
  }, [barRef, count]);

  return (
    <div ref={ref} className="canvas-menu nokey" role="menu" aria-label="对齐和分布" style={place}>
      {alignments.filter((item) => count >= item.atLeast).map(({ how, icon, label }) => (
        <MenuItem key={how} action={{ label, icon, run: () => commands.align(how) }} onDone={onClose} />
      ))}
    </div>
  );
}

interface CanvasToolsProps {
  commands: CanvasCommands;
  pointerMode: PointerMode;
  onPointerMode: (mode: PointerMode) => void;
  onAddNote: () => void;
}

/** 画布下方的工具条 */
export function CanvasTools({ commands, onAddNote, onPointerMode, pointerMode }: CanvasToolsProps) {
  const { store } = commands.session;
  const { canRedo, canUndo } = useSyncExternalStore(store.subscribe, store.get, store.get);
  return (
    <div className="canvas-tools nokey" role="toolbar" aria-label="画布工具">
      <IconButton label="选择和框选（V）" active={pointerMode === "select"} onClick={() => onPointerMode("select")}><BoxSelect size={17} aria-hidden="true" /></IconButton>
      <IconButton label="拖动画布（H，或按住空格）" active={pointerMode === "pan"} onClick={() => onPointerMode("pan")}><Hand size={17} aria-hidden="true" /></IconButton>
      <i aria-hidden="true" />
      <IconButton label="撤销（Ctrl+Z）" disabled={!canUndo} onClick={() => commands.session.undo()}><Undo2 size={17} aria-hidden="true" /></IconButton>
      <IconButton label="重做（Ctrl+Shift+Z）" disabled={!canRedo} onClick={() => commands.session.redo()}><Redo2 size={17} aria-hidden="true" /></IconButton>
      <i aria-hidden="true" />
      <IconButton label="加便签（N）" onClick={onAddNote}><StickyNote size={17} aria-hidden="true" /></IconButton>
      <IconButton label="加分组框（Ctrl+G）" onClick={() => void commands.addFrame()}><Frame size={17} aria-hidden="true" /></IconButton>
      <i aria-hidden="true" />
      <IconButton label="缩小" onClick={commands.zoomOut}><Minus size={17} aria-hidden="true" /></IconButton>
      <IconButton label="放大" onClick={commands.zoomIn}><Plus size={17} aria-hidden="true" /></IconButton>
    </div>
  );
}

/** 左上角的页切换 */
export function PageMenu({ commands }: { commands: CanvasCommands }) {
  const { store } = commands.session;
  const { pageId, pages } = useSyncExternalStore(store.subscribe, store.get, store.get);
  const [open, setOpen] = useState(false);
  const current = pages.find((page) => page.id === pageId) ?? pages[0];
  return (
    <div className="canvas-pages nokey">
      <button className="canvas-pages-current" type="button" aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <span>{current.name}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {open ? <PageList commands={commands} onClose={() => setOpen(false)} /> : null}
    </div>
  );
}

function PageList({ commands, onClose }: { commands: CanvasCommands; onClose: () => void }) {
  const { store } = commands.session;
  const { pageId, pages } = useSyncExternalStore(store.subscribe, store.get, store.get);
  const ref = useRef<HTMLDivElement | null>(null);
  const [renaming, setRenaming] = useState<string | null>(null);
  useMenu(ref, onClose);
  return (
    <div ref={ref} className="canvas-menu canvas-page-list" role="menu" aria-label="画布页">
      {pages.map((page) => (
        <div key={page.id} className={clsx("canvas-page-row", page.id === pageId && "active")}>
          {renaming === page.id ? (
            <input
              className="input"
              defaultValue={page.name}
              autoFocus
              maxLength={40}
              aria-label="页名"
              onFocus={(event) => event.target.select()}
              onBlur={(event) => {
                commands.renamePage(page.id, event.target.value);
                setRenaming(null);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing) {
                  event.currentTarget.blur();
                }
              }}
            />
          ) : (
            <button type="button" role="menuitemradio" aria-checked={page.id === pageId} onClick={() => { store.openPage(page.id); onClose(); }}>
              <span>{page.name}</span>
              <small>{page.nodes.length > 0 ? `${page.nodes.length} 个节点` : "空白"}</small>
            </button>
          )}
          <IconButton label={`重命名${page.name}`} onClick={() => setRenaming(page.id)}><Pencil size={14} aria-hidden="true" /></IconButton>
          <IconButton label={`删除${page.name}`} disabled={pages.length === 1} onClick={() => commands.removePage(page.id)}><Trash2 size={14} aria-hidden="true" /></IconButton>
        </div>
      ))}
      <button type="button" role="menuitem" disabled={pages.length >= maxCanvasPages} onClick={() => { commands.addPage(); onClose(); }}>
        <Plus size={15} aria-hidden="true" />
        <span>新建一页</span>
      </button>
    </div>
  );
}
