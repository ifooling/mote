// 链接预览（仿 memos 的 GetLinkMetadata / BatchGetLinkMetadata）：
// 共享类型定义与 Markdown 正文 URL 提取逻辑，前后端共用同一套提取与去重规则。

export interface LinkMetadata {
  url: string;
  title: string;
  description: string;
  image: string;
  siteName?: string;
  favicon?: string;
}

/** 单条 memo 最多提取并展示的预览卡片数量，避免纯链接清单刷屏 */
export const MAX_PREVIEW_LINKS_PER_MEMO = 4;

/** 常见直链媒体 / 二进制附件后缀：直接跳过 OG 抓取 */
const BINARY_EXT_RE =
  /\.(?:png|jpe?g|gif|webp|avif|svg|ico|bmp|tiff?|mp4|webm|mov|avi|mkv|mp3|wav|ogg|flac|m4a|aac|pdf|zip|tar|gz|tgz|bz2|xz|7z|rar|dmg|exe|msi|apk|ipa|wasm)(?:$|[?#])/i;

/** 去掉围栏代码块，避免把示例代码里的 URL 当成可预览链接 */
function stripFencedCode(content: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of content.split("\n")) {
    const m = line.match(/^[ \t]*(`{3,}|~{3,})/);
    if (m) {
      if (!fence) {
        fence = m[1][0];
        continue;
      }
      if (m[1][0] === fence) {
        fence = null;
        continue;
      }
    }
    if (!fence) out.push(line);
  }
  return out.join("\n");
}

/** 去掉行内代码（支持多反引号包裹） */
function stripInlineCode(text: string): string {
  return text.replace(/(`+)[^`\n]*?\1/g, " ");
}

/**
 * 去掉裸 URL 尾部误带入的中英文标点；保留平衡括号（例如 Wikipedia 的 `.../Foo_(bar)`）。
 */
function trimTrailingUrlPunct(raw: string): string {
  let s = raw;
  while (s.length > 0) {
    const last = s[s.length - 1];
    if (/[.,;:!?'"`~<>，。；：！？、“”‘’「」『』《》【】（）\]}]/.test(last)) {
      s = s.slice(0, -1);
      continue;
    }
    if (last === ")") {
      const opens = (s.match(/\(/g) ?? []).length;
      const closes = (s.match(/\)/g) ?? []).length;
      if (closes > opens) {
        s = s.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return s;
}

/** 客户端轻量规范化：校验 http(s)、去掉 hash（锚点不影响页面 OG） */
export function canonicalizePreviewUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.hostname || !parsed.hostname.includes(".")) return null;
  parsed.hash = "";
  const normalized = parsed.toString();
  if (BINARY_EXT_RE.test(parsed.pathname)) return null;
  return normalized;
}

/**
 * 从 Markdown 正文中按出现顺序提取需要预览的公网 HTTP(S) URL：
 * - 跳过围栏代码块、行内代码、Markdown 图片 `![alt](url)`、HTML `<img ...>`；
 * - 支持 Markdown 链接 `[text](url)`、尖括号自动链接 `<url>` 和裸链接；
 * - 按规范化 URL 去重，最多返回 `limit` 条。
 */
export function extractPreviewUrls(content: string, limit = MAX_PREVIEW_LINKS_PER_MEMO): string[] {
  if (!content || !/https?:\/\//i.test(content)) return [];

  // 1. 剔除代码块、行内代码、Markdown 图片与 HTML <img>
  const cleaned = stripInlineCode(stripFencedCode(content))
    .replace(/!\[[^\]]*\]\((?:[^()\s]+|\([^()\s]*\))*(?:\s+["'][^"']*["'])?\)/g, " ")
    .replace(/<img\b[^>]*>/gi, " ");

  const found: { index: number; url: string }[] = [];
  const usedRanges: [number, number][] = [];

  const overlaps = (start: number, end: number) => usedRanges.some(([s, e]) => start < e && end > s);

  // 2. Markdown 链接：[label](https://... "optional title")，支持 URL 内一层平衡括号
  const mdLinkRe = /\[[^\]]*\]\(\s*<?(https?:\/\/(?:[^\s()<>]+|\([^\s()<>]*\))+)>?(?:\s+["'][^"']*["'])?\s*\)/gi;
  for (const m of cleaned.matchAll(mdLinkRe)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    usedRanges.push([start, end]);
    const url = canonicalizePreviewUrl(m[1]);
    if (url) found.push({ index: start, url });
  }

  // 3. 尖括号自动链接：<https://...>
  const autoLinkRe = /<(https?:\/\/[^\s<>]+)>/gi;
  for (const m of cleaned.matchAll(autoLinkRe)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlaps(start, end)) continue;
    usedRanges.push([start, end]);
    const url = canonicalizePreviewUrl(m[1]);
    if (url) found.push({ index: start, url });
  }

  // 4. 裸链接：https://... / http://...
  const bareUrlRe = /https?:\/\/[^\s<>"'`]+/gi;
  for (const m of cleaned.matchAll(bareUrlRe)) {
    const start = m.index ?? 0;
    const end = start + m[0].length;
    if (overlaps(start, end)) continue;
    const candidate = trimTrailingUrlPunct(m[0]);
    const url = canonicalizePreviewUrl(candidate);
    if (url) found.push({ index: start, url });
  }

  // 按正文出现顺序排序并去重
  found.sort((a, b) => a.index - b.index);
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of found) {
    if (seen.has(item.url)) continue;
    seen.add(item.url);
    out.push(item.url);
    if (out.length >= limit) break;
  }
  return out;
}
