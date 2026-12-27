"use client";

// 选项文字较长或由用户命名时，用它代替原生 <select>：原生控件的文字不能换行，列窄时会被截断。
// 键盘操作与原生一致：方向键、Home/End、PageUp/PageDown、输入文字定位、Enter/空格/Tab 选择、Esc 取消。
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { Check, ChevronDown, X } from "lucide-react";
import clsx from "clsx";
import { SourceDetail, sourceTone } from "@/components/tone";
import { phoneLayout, useMediaQuery } from "@/components/ui/use-media-query";

export interface SelectMenuOption {
  value: string;
  label: string;
  /** 第二行说明 */
  detail?: string;
  /** 相邻且同名的选项归为一组 */
  group?: string;
}

interface SelectMenuProps {
  id?: string;
  value: string;
  options: SelectMenuOption[];
  onChange: (value: string) => void;
  /** 没有匹配的选项时显示 */
  placeholder?: string;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
}

const viewportMargin = 8;
const menuGap = 4;
const menuMaxWidth = 480;
const menuMaxHeight = 420;
const pageStep = 8;
const typeaheadResetMs = 700;

/** Popover 位于最上层，不受父级滚动区域、模糊背景和层级影响 */
function supportsPopover(): boolean {
  return typeof HTMLElement !== "undefined" && typeof HTMLElement.prototype.showPopover === "function";
}

function place(menu: HTMLElement, trigger: HTMLElement): void {
  const list = menu.querySelector<HTMLElement>("[role=listbox]");
  const anchor = trigger.getBoundingClientRect();
  const viewWidth = document.documentElement.clientWidth;
  const viewHeight = window.innerHeight;
  const below = viewHeight - anchor.bottom - menuGap - viewportMargin;
  const above = anchor.top - menuGap - viewportMargin;
  const scrollTop = list?.scrollTop ?? 0;
  const { style } = menu;
  const maxWidth = Math.min(Math.max(anchor.width, menuMaxWidth), viewWidth - viewportMargin * 2);
  style.minWidth = `${Math.min(anchor.width, maxWidth)}px`;
  style.maxWidth = `${maxWidth}px`;
  style.maxHeight = "none";
  const upward = menu.offsetHeight > below && above > below;
  style.maxHeight = `${Math.max(120, Math.min(menuMaxHeight, upward ? above : below))}px`;
  style.left = `${Math.max(viewportMargin, Math.min(anchor.left, viewWidth - viewportMargin - menu.offsetWidth))}px`;
  style.top = upward ? "auto" : `${anchor.bottom + menuGap}px`;
  style.bottom = upward ? `${viewHeight - anchor.top + menuGap}px` : "auto";
  if (list) {
    list.scrollTop = scrollTop; // 量高度时会丢失滚动位置
  }
}

export function SelectMenu({ id, value, options, onChange, placeholder = "请选择", disabled, className, "aria-label": ariaLabel }: SelectMenuProps) {
  const baseId = useId();
  const triggerRef = useRef<HTMLButtonElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const typed = useRef({ text: "", at: 0 });
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(-1);
  const isPhone = useMediaQuery(phoneLayout);
  const selectedIndex = options.findIndex((option) => option.value === value);
  const selected = options[selectedIndex] ?? null;
  const optionId = (index: number): string => `${baseId}-option-${index}`;

  useLayoutEffect(() => {
    const menu = menuRef.current;
    const trigger = triggerRef.current;
    if (!open || !menu || !trigger) {
      return;
    }
    if (supportsPopover() && !menu.matches(":popover-open")) {
      menu.showPopover();
    }
    if (isPhone) {
      menu.removeAttribute("style"); // 底部面板的位置由样式表决定
      return;
    }
    place(menu, trigger);
    const reposition = (event: Event): void => {
      if (event.target instanceof Node && menu.contains(event.target)) {
        return; // 菜单自身的滚动
      }
      const { bottom, top } = trigger.getBoundingClientRect();
      if (bottom < 0 || top > window.innerHeight) {
        setOpen(false);
      } else {
        place(menu, trigger);
      }
    };
    // 手机上点击按钮不一定会获得焦点，不能只靠失焦关闭
    const closeOutside = (event: PointerEvent): void => {
      if (event.target instanceof Node && !menu.contains(event.target) && !trigger.contains(event.target)) {
        setOpen(false);
      }
    };
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", reposition, true);
    document.addEventListener("pointerdown", closeOutside, true);
    return () => {
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", reposition, true);
      document.removeEventListener("pointerdown", closeOutside, true);
    };
  }, [isPhone, open, options]);

  useEffect(() => {
    if (open && active >= 0) {
      menuRef.current?.querySelector(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
    }
  }, [active, open]);

  function openAt(index: number): void {
    if (options.length > 0) {
      triggerRef.current?.focus(); // Safari 点击按钮时不会聚焦，键盘操作会失效
      setActive(Math.min(Math.max(index, 0), options.length - 1));
      setOpen(true);
    }
  }

  function choose(index: number): void {
    setOpen(false);
    const option = options[index];
    if (option && option.value !== value) {
      onChange(option.value);
    }
  }

  function findTyped(key: string): number {
    const now = Date.now();
    const text = (now - typed.current.at > typeaheadResetMs ? "" : typed.current.text) + key.toLowerCase();
    typed.current = { text, at: now };
    // 连续按同一个键时在匹配项之间循环
    const query = [...text].every((char) => char === text[0]) ? text[0] : text;
    const from = Math.max(open ? active : selectedIndex, 0) + (query.length === 1 ? 1 : 0);
    const order = options.map((_, offset) => (from + offset) % options.length);
    const matches = (test: (text: string) => boolean): number | undefined =>
      order.find((index) => test(options[index].label.toLowerCase()));
    return (
      matches((label) => label.startsWith(query)) ??
      matches((label) => label.includes(query)) ??
      order.find((index) => options[index].detail?.toLowerCase().includes(query)) ??
      -1
    );
  }

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>): void {
    const { altKey, ctrlKey, key, metaKey } = event;
    if (ctrlKey || metaKey || event.nativeEvent.isComposing) {
      return;
    }
    const isTyping = key.length === 1 && key !== " " && !altKey;
    if (!open) {
      if (key === "Enter" || key === " " || key === "ArrowDown" || key === "ArrowUp") {
        openAt(selectedIndex);
      } else if (key === "Home" || key === "End") {
        openAt(key === "Home" ? 0 : options.length - 1);
      } else if (isTyping) {
        const match = findTyped(key);
        openAt(match >= 0 ? match : selectedIndex);
      } else {
        return;
      }
      event.preventDefault();
      return;
    }

    if (key === "Tab") {
      choose(active); // 与原生一致：选中后焦点继续移动
      return;
    }
    const moves: Record<string, number> = {
      ArrowDown: active + 1,
      ArrowUp: active - 1,
      PageDown: active + pageStep,
      PageUp: active - pageStep,
      Home: 0,
      End: options.length - 1,
    };
    if (key === "Escape") {
      setOpen(false);
    } else if (key === "Enter" || key === " " || (altKey && key === "ArrowUp")) {
      choose(active);
    } else if (key in moves) {
      openAt(moves[key]);
    } else if (isTyping) {
      const match = findTyped(key);
      if (match >= 0) {
        setActive(match);
      }
    } else {
      return;
    }
    event.preventDefault();
    event.stopPropagation(); // Esc 不要同时关闭外层的抽屉或弹窗
  }

  const groups: Array<{ name: string; items: number[] }> = [];
  options.forEach((option, index) => {
    const name = option.group ?? "";
    if (groups.at(-1)?.name === name) {
      groups.at(-1)?.items.push(index);
    } else {
      groups.push({ name, items: [index] });
    }
  });

  return (
    <>
      <button
        ref={triggerRef}
        id={id}
        className={clsx("select select-menu", open && "open", className)}
        type="button"
        role="combobox"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? `${baseId}-list` : undefined}
        aria-activedescendant={open && active >= 0 ? optionId(active) : undefined}
        aria-label={ariaLabel}
        disabled={disabled}
        onClick={() => (open ? setOpen(false) : openAt(selectedIndex))}
        onKeyDown={handleKeyDown}
        onKeyUp={(event) => {
          if (event.key === " ") {
            event.preventDefault(); // Firefox 会在松开空格时再触发一次点击
          }
        }}
        onBlur={() => setOpen(false)}
      >
        <span className="select-menu-value">
          <span className={clsx("select-menu-label", !selected && "placeholder")}>{selected?.label ?? placeholder}</span>
          {selected?.detail ? <span className="select-menu-detail"><SourceDetail text={selected.detail} /></span> : null}
        </span>
        <ChevronDown size={16} aria-hidden="true" />
      </button>
      {open
        ? createPortal(
            <div
              ref={menuRef}
              className={clsx("select-menu-popover", isPhone && "sheet")}
              popover={supportsPopover() ? "manual" : undefined}
              onMouseDown={(event) => event.preventDefault()} // 焦点留在按钮上
              onClick={(event) => {
                if (event.target === event.currentTarget) {
                  setOpen(false); // 点击底部面板以外的背景
                }
              }}
            >
            <div className="select-menu-panel">
            {isPhone ? (
              <div className="panel-header">
                <h2>{ariaLabel ?? triggerRef.current?.labels?.[0]?.textContent ?? "选择"}</h2>
                <button className="icon-button ghost" type="button" tabIndex={-1} aria-label="关闭" onClick={() => setOpen(false)}>
                  <X size={18} aria-hidden="true" />
                </button>
              </div>
            ) : null}
            <div id={`${baseId}-list`} className="select-menu-list" role="listbox" aria-label={ariaLabel ?? "选项"}>
              {groups.map((group, groupIndex) => (
                <div
                  key={`${group.name}-${groupIndex}`}
                  role={group.name ? "group" : "presentation"}
                  aria-labelledby={group.name ? `${baseId}-group-${groupIndex}` : undefined}
                >
                  {group.name ? <div className="select-menu-group" data-source={sourceTone(group.name)} id={`${baseId}-group-${groupIndex}`}>{group.name}</div> : null}
                  {group.items.map((index) => {
                    const option = options[index];
                    return (
                      <div
                        key={option.value}
                        id={optionId(index)}
                        data-index={index}
                        className={clsx("select-menu-option", index === active && "active")}
                        role="option"
                        aria-selected={index === selectedIndex}
                        onMouseMove={() => index !== active && setActive(index)}
                        onClick={() => choose(index)}
                      >
                        <span className="select-menu-value">
                          <span className="select-menu-label">{option.label}</span>
                          {option.detail ? <span className="select-menu-detail"><SourceDetail text={option.detail} /></span> : null}
                        </span>
                        {index === selectedIndex ? <Check size={16} aria-hidden="true" /> : null}
                      </div>
                    );
                  })}
                </div>
              ))}
            </div>
            </div>
            </div>,
            // 模态对话框打开时，对话框以外的内容不可操作
            triggerRef.current?.closest("dialog") ?? document.body,
          )
        : null}
    </>
  );
}
