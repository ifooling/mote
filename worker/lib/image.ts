// 图片格式识别：看文件头，不信 Content-Type / 扩展名。只认浏览器能直接显示的位图。
// SVG 故意不支持：它能内嵌脚本，公开主页 / 分享页展示时会变成 XSS 入口。
export interface ImageInfo {
  mime: string;
  ext: string;
}

export function sniffImage(b: Uint8Array): ImageInfo | null {
  if (b.length < 12) return null;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return { mime: "image/jpeg", ext: "jpg" };
  // 完整 8 字节 PNG 签名：\x89PNG\r\n\x1a\n
  if (
    b[0] === 0x89 &&
    b[1] === 0x50 &&
    b[2] === 0x4e &&
    b[3] === 0x47 &&
    b[4] === 0x0d &&
    b[5] === 0x0a &&
    b[6] === 0x1a &&
    b[7] === 0x0a
  ) {
    return { mime: "image/png", ext: "png" };
  }
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return { mime: "image/gif", ext: "gif" };
  // 完整 RIFF....WEBP 头，避免任意文件偏移 8 字节伪造 WEBP
  if (
    b[0] === 0x52 &&
    b[1] === 0x49 &&
    b[2] === 0x46 &&
    b[3] === 0x46 &&
    b[8] === 0x57 &&
    b[9] === 0x45 &&
    b[10] === 0x42 &&
    b[11] === 0x50
  ) {
    return { mime: "image/webp", ext: "webp" };
  }
  // AVIF: 偏移 4 开始是 "ftypavif" / "ftypavis"
  const brand = String.fromCharCode(...b.subarray(4, 12));
  if (brand === "ftypavif" || brand === "ftypavis") return { mime: "image/avif", ext: "avif" };
  return null;
}
