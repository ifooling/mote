// 从 memo 内容中提取 #tag，支持 #a/b/c 层级。前后端共用。
// 规则：# 必须位于行首或空白之后，后接非空白字符；`# 标题` 这类 Markdown 标题不会被识别。
export const TAG_RE = /(^|\s)#([^\s#]+)/gu;
export const TRAILING_PUNCT = /[.,;:!?，。；：！？、)）\]】"'”’]+$/u;

export function normalizeTag(raw: string): string | null {
  const cleaned = raw.replace(TRAILING_PUNCT, "");
  const parts = cleaned.split("/").map((p) => p.trim()).filter(Boolean);
  return parts.length ? parts.join("/") : null;
}

/** 去掉代码块和行内代码，避免把代码里的 # 当成标签 */
function stripCode(content: string): string {
  return content.replace(/```[\s\S]*?```/g, " ").replace(/`[^`\n]*`/g, " ");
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
