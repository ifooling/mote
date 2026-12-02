// 图片附件的通用约束：前端选图时先自查一遍，服务端再按同一组数字兜底校验。
// 图片走原图上传（不转码），所以上限设得比压缩方案宽松一点。
export const MAX_IMAGES = 9;
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** 单次提交的总量上限：Worker 会把整个 multipart 解析进内存，9 张 8 MB 会顶到 isolate 内存上限 */
export const MAX_UPLOAD_BYTES = 24 * 1024 * 1024;

/** 浏览器 file input 的 accept；故意不含 SVG（可带脚本，公开页会变成 XSS 入口） */
export const IMAGE_ACCEPT = "image/jpeg,image/png,image/gif,image/webp,image/avif";

/** 正文里图片的地址前缀：`![图片](/api/attachments/<id>)` */
export const ATTACHMENT_URL_PREFIX = "/api/attachments/";
/** 公开页 / 分享页用的访客可访问地址，由渲染时替换 */
export const PUBLIC_ATTACHMENT_URL_PREFIX = "/api/public/attachments/";

export const ATTACHMENT_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** 附件 id 由浏览器先生成（先插进正文，发送时随文件一起上传），服务端只校验格式 */
export function newAttachmentId(): string {
  if (typeof crypto !== "undefined" && "randomUUID" in crypto) return crypto.randomUUID();
  // 非安全上下文（例如 HTTP 内网地址）没有 randomUUID，退回拼一个 v4
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** 正文里的图片地址（自己站点上的附件），用于判断能不能点开大图 */
export function isAttachmentUrl(src: string): boolean {
  return src.startsWith(ATTACHMENT_URL_PREFIX) || src.startsWith(PUBLIC_ATTACHMENT_URL_PREFIX);
}

/** 有些系统的 File.type 是空的，退回看扩展名 */
export function looksLikeImage(file: { type: string; name: string }): boolean {
  if (file.type.startsWith("image/")) return /^image\/(jpeg|png|gif|webp|avif)$/.test(file.type);
  return /\.(jpe?g|png|gif|webp|avif)$/i.test(file.name);
}
