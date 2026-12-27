// 上传站点图标之前，先在浏览器里把图缩小、放进透明的正方形、转成 PNG：手机拍的大图也能直接用，访客下载的图标也不会太大。
// 最终以服务端的检查（lib/site-icon.ts）为准。
import { siteIconFormats, siteIconLimits, siteIconTypes } from "@/lib/site-icon-types";

/** 选好文件之后先看一眼。没有问题时返回 null */
export function fileProblem({ size, type }: Pick<File, "size" | "type">): string | null {
  if (!siteIconTypes.some((item) => item === type)) {
    return `站点图标只支持 ${siteIconFormats} 图片，请换一张`;
  }
  return size === 0 ? "这个文件是空的，请换一张图片" : null;
}

/** 画布的边长，以及图在里面的位置和大小。大图等比缩小到 max 以内，小图不放大；短的一边居中 */
export function squareFit(width: number, height: number, max: number = siteIconLimits.side): { side: number; x: number; y: number; width: number; height: number } {
  const scale = Math.min(1, max / Math.max(width, height));
  const [drawnWidth, drawnHeight] = [width, height].map((length) => Math.max(1, Math.round(length * scale))); // 很细长的图，短边也至少留 1 像素
  const side = Math.max(drawnWidth, drawnHeight);
  // 取整数的位置，否则边缘会糊
  return { side, x: Math.floor((side - drawnWidth) / 2), y: Math.floor((side - drawnHeight) / 2), width: drawnWidth, height: drawnHeight };
}

async function openImage(file: File): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(file);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return image;
  } catch {
    throw new Error("浏览器打不开这张图片，文件可能已经损坏，请换一张");
  } finally {
    URL.revokeObjectURL(url);
  }
}

/** 出错时抛出可以直接显示的说明 */
export async function squarePng(file: File): Promise<Blob> {
  const problem = fileProblem(file);
  if (problem) {
    throw new Error(problem);
  }
  const image = await openImage(file);
  const { height, side, width, x, y } = squareFit(image.naturalWidth, image.naturalHeight);
  const canvas = document.createElement("canvas");
  canvas.width = side;
  canvas.height = side;
  const context = canvas.getContext("2d");
  if (context) {
    context.imageSmoothingQuality = "high";
    context.drawImage(image, x, y, width, height);
  }
  const png = context && (await new Promise<Blob | null>((resolve) => canvas.toBlob(resolve, "image/png")));
  if (!png) {
    throw new Error("浏览器没能处理这张图片，请换一张，或者换一个浏览器再试");
  }
  if (png.size > siteIconLimits.bytes) {
    throw new Error(`这张图片处理之后仍然超过 ${siteIconLimits.sizeText}，请换一张简单一些的图`);
  }
  return png;
}
