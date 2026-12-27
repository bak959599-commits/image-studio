/** 从文件头读取图片的实际像素尺寸，支持 PNG / JPEG / WebP；无法识别时返回 null */
export function readImageDimensions(bytes: Uint8Array): { width: number; height: number } | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const ascii = (offset: number, length: number): string => String.fromCharCode(...bytes.subarray(offset, offset + length));
  try {
    if (view.getUint32(0) === 0x89504e47) {
      return valid(view.getUint32(16), view.getUint32(20));
    }
    if (view.getUint16(0) === 0xffd8) {
      return readJpeg(view);
    }
    if (ascii(0, 4) === "RIFF" && ascii(8, 4) === "WEBP") {
      const chunk = ascii(12, 4);
      if (chunk === "VP8X") {
        const uint24 = (offset: number): number => view.getUint16(offset, true) | (view.getUint8(offset + 2) << 16);
        return valid(uint24(24) + 1, uint24(27) + 1);
      }
      if (chunk === "VP8L") {
        const bits = view.getUint32(21, true);
        return valid((bits & 0x3fff) + 1, ((bits >> 14) & 0x3fff) + 1);
      }
      if (chunk === "VP8 ") {
        return valid(view.getUint16(26, true) & 0x3fff, view.getUint16(28, true) & 0x3fff);
      }
    }
  } catch {
    // 文件被截断
  }
  return null;
}

function valid(width: number, height: number): { width: number; height: number } | null {
  return width > 0 && height > 0 ? { width, height } : null;
}

function readJpeg(view: DataView): { width: number; height: number } | null {
  let offset = 2;
  while (offset < view.byteLength) {
    if (view.getUint8(offset) !== 0xff) {
      return null;
    }
    const marker = view.getUint8(offset + 1);
    if (marker === 0xff) {
      offset += 1; // 填充字节
      continue;
    }
    // SOF0–SOF15，排除 DHT(C4) / JPG(C8) / DAC(CC)
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return valid(view.getUint16(offset + 7), view.getUint16(offset + 5));
    }
    offset += 2 + view.getUint16(offset + 2);
  }
  return null;
}
