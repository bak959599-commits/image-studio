/** 从素材列表拖到画布时，用来认出是哪张图 */
export const libraryDragType = "application/x-image-studio-library-image";

type DragLike = Pick<DragEvent, "dataTransfer" | "preventDefault">;

const carries = (event: DragLike, type: string): boolean => event.dataTransfer?.types.includes(type) ?? false;

/**
 * 画布收不收正在拖的东西：电脑里的文件和左侧素材收，其余（例如往便签里拖文字）不管。
 * dragover 和 drop 都要用它：不拦下 dragover，浏览器就不允许放下，drop 根本不会触发。
 */
export function acceptDrag(event: DragLike): boolean {
  if (!carries(event, "Files") && !carries(event, libraryDragType)) {
    return false;
  }
  event.preventDefault();
  return true;
}

/** 文件掉在画布以外时，浏览器会打开它、离开这个页面。画布页开着时挡掉，返回停止的函数。只挡文件，拖文字照常 */
export function blockStrayFiles(): () => void {
  const block = (event: DragEvent): void => {
    if (carries(event, "Files") && !event.defaultPrevented) { // 画布已经收下的不管
      event.preventDefault();
      (event.dataTransfer as DataTransfer).dropEffect = "none";
    }
  };
  window.addEventListener("dragover", block);
  window.addEventListener("drop", block);
  return () => {
    window.removeEventListener("dragover", block);
    window.removeEventListener("drop", block);
  };
}
