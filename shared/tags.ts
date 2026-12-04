// 从 memo 内容中提取 #tag，支持 #a/b/c 层级。前后端共用。
// 规则：# 必须位于行首或空白之后，后接非空白字符；`# 标题` 这类 Markdown 标题不会被识别。
export const TAG_RE = /(^|\s)#([^\s#]+)/gu;
export const TRAILING_PUNCT = /[.,;:!?，。；：！？、)）\]】"'”’]+$/u;

export function normalizeTag(raw: string): string | null {
  const cleaned = raw.replace(TRAILING_PUNCT, "");
  const parts = cleaned.split("/").map((p) => p.trim()).filter(Boolean);
  return parts.length ? parts.join("/") : null;
}

/** 去掉围栏代码块（``` 与 ~~~）和行内代码，避免把代码里的 # 当成标签 */
function stripCode(content: string): string {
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
  return out.join("\n").replace(/(`+)[^`\n]*?\1/g, " ");
}

/** #a/b/c 的祖先路径：a、a/b、a/b/c（仿 memos 的 implied ancestors） */
export function tagWithAncestors(tag: string): string[] {
  const parts = tag.split("/").filter(Boolean);
  return parts.map((_, i) => parts.slice(0, i + 1).join("/"));
}

/** 写入 memo_tags 的标签集合：并入所有祖先，父标签筛选就变成精确 membership */
export function withAncestorTags(tags: string[]): string[] {
  const out = new Set<string>();
  for (const tag of tags) for (const item of tagWithAncestors(tag)) out.add(item);
  return [...out];
}

export function extractTags(content: string): string[] {
  const tags = new Set<string>();
  for (const m of stripCode(content).matchAll(TAG_RE)) {
    const tag = normalizeTag(m[2]);
    if (tag) tags.add(tag);
  }
  return [...tags];
}

/** 对非代码段中的单个文本片段执行标签改写或删除 */
function rewriteSegmentTags(segment: string, fromTag: string, toTag: string | null): string {
  return segment.replace(TAG_RE, (full, prefix: string, rawBody: string) => {
    const punctMatch = rawBody.match(TRAILING_PUNCT);
    const suffix = punctMatch ? punctMatch[0] : "";
    const core = suffix ? rawBody.slice(0, -suffix.length) : rawBody;
    const norm = normalizeTag(core);
    if (!norm) return full;
    const exact = norm === fromTag;
    const child = norm.startsWith(fromTag + "/");
    if (!exact && !child) return full;
    if (toTag === null) {
      return `${prefix}${suffix}`;
    }
    const nextTag = exact ? toTag : `${toTag}${norm.slice(fromTag.length)}`;
    return `${prefix}#${nextTag}${suffix}`;
  });
}

/** 改写单行非围栏代码块内容：跳过行内代码 `...` */
function rewriteLineOutsideInlineCode(line: string, fromTag: string, toTag: string | null): string {
  let out = "";
  let i = 0;
  let buf = "";
  const flush = () => {
    if (!buf) return;
    out += rewriteSegmentTags(buf, fromTag, toTag);
    buf = "";
  };
  while (i < line.length) {
    if (line[i] === "`") {
      let ticks = 0;
      while (i + ticks < line.length && line[i + ticks] === "`") ticks++;
      const delim = "`".repeat(ticks);
      const end = line.indexOf(delim, i + ticks);
      if (end !== -1) {
        flush();
        out += line.slice(i, end + ticks);
        i = end + ticks;
        continue;
      }
    }
    buf += line[i];
    i++;
  }
  flush();
  return out;
}

/**
 * 在 Markdown 正文中批量重命名/合并（toTag 非空）或删除（toTag === null）指定标签及其子标签。
 * 跳过围栏代码块（``` / ~~~）与行内代码，不破坏代码内容。
 */
export function rewriteTagsInContent(content: string, fromTag: string, toTag: string | null): string {
  const from = normalizeTag(fromTag.replace(/^#/, ""));
  if (!from) return content;
  const to = toTag === null ? null : normalizeTag(toTag.replace(/^#/, ""));
  if (toTag !== null && !to) return content;

  const lines = content.split("\n");
  let fence: string | null = null;
  const out: string[] = [];

  for (const line of lines) {
    const m = line.match(/^[ \t]*(`{3,}|~{3,})/);
    if (m) {
      if (!fence) {
        fence = m[1][0];
        out.push(line);
        continue;
      }
      if (m[1][0] === fence) {
        fence = null;
        out.push(line);
        continue;
      }
    }
    if (fence) {
      out.push(line);
      continue;
    }
    let next = rewriteLineOutsideInlineCode(line, from, to);
    if (to === null && next !== line) {
      // 删除标签后压缩同行的多余空格，如果整行原本只有被删标签则移除该行
      next = next.replace(/[ \t]{2,}/g, " ").trimEnd();
      if (!next.trim()) continue;
    }
    out.push(next);
  }

  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/** 若正文中尚无该精确标签，则在文末干净追加 `#tag` */
export function appendTagToContent(content: string, rawTag: string): string {
  const tag = normalizeTag(rawTag.replace(/^#/, ""));
  if (!tag) return content;
  const existing = extractTags(content);
  if (existing.includes(tag)) return content;
  const trimmed = content.trimEnd();
  if (!trimmed) return `#${tag}`;
  const lastLine = trimmed.slice(trimmed.lastIndexOf("\n") + 1);
  // 若末行已经是纯标签行，直接空格接在同行；否则另起一行
  const pureTagsLine = /^(?:#[^\s#]+\s*)+$/u.test(lastLine.trim());
  return pureTagsLine ? `${trimmed} #${tag}` : `${trimmed}\n#${tag}`;
}
