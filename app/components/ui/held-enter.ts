/**
 * 按住回车不放时，浏览器会对着焦点所在的按钮连续触发点击：“生成”会每隔一会儿提交一次、各扣一次费，“关闭”和打开它的按钮会来回切换。
 * 只有第一下算；松开再按照常。空格在松开时才触发，不会连发。输入框里的回车不管，多行文本要能连续换行。
 */
const pressable = 'button, a, summary, [role="button"], input[type="submit"], input[type="button"], input[type="reset"], input[type="image"]';

export function isHeldEnter({ key, repeat }: Pick<KeyboardEvent, "key" | "repeat">, target: Pick<Element, "matches"> | null): boolean {
  return key === "Enter" && repeat && target !== null && target.matches(pressable);
}

/** 在外壳里启用一次，返回取消的函数 */
export function ignoreHeldEnter(): () => void {
  const onKeyDown = (event: KeyboardEvent): void => {
    if (isHeldEnter(event, event.target instanceof Element ? event.target : null)) {
      event.preventDefault(); // 浏览器不再触发点击
      event.stopImmediatePropagation(); // role="button" 的元素是自己处理按键的
    }
  };
  window.addEventListener("keydown", onKeyDown, true);
  return () => window.removeEventListener("keydown", onKeyDown, true);
}
