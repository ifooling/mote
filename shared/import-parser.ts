// 多格式笔记导入解析器（前端执行）：支持 mote JSON、flomo 导出 HTML、mote 导出 Markdown 与普通 .md 文件。
import { appendTagToContent } from "./tags";

export interface ImportItem {
  content: string;
  createdAt?: number;
  updatedAt?: number;
  pinnedAt?: number | null;
  archivedAt?: number | null;
  tags?: string[];
}

export interface ParsedImport {
  items: ImportItem[];
  formatLabel: string;
  warnings: string[];
}

function parseTime(raw: unknown): number | undefined {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    return raw < 1e11 ? Math.round(raw * 1000) : Math.round(raw);
  }
  if (typeof raw === "string") {
    const s = raw.trim();
    if (!s) return undefined;
    // flomo 常见格式：YYYY-MM-DD HH:mm:ss（按本地时间解析）
    const m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})(?:[ T](\d{1,2}):(\d{1,2})(?::(\d{1,2}))?)?$/);
    if (m) {
      const d = new Date(
        Number(m[1]),
        Number(m[2]) - 1,
        Number(m[3]),
        Number(m[4] ?? 0),
        Number(m[5] ?? 0),
        Number(m[6] ?? 0),
      );
      if (Number.isFinite(d.getTime())) return d.getTime();
    }
    const ts = Date.parse(s);
    if (Number.isFinite(ts) && ts > 0) return ts;
  }
  return undefined;
}

/** 解析 mote 导出 JSON 或通用对象数组 JSON */
export function parseJsonImport(text: string): ImportItem[] {
  const data = JSON.parse(text) as unknown;
  const list = Array.isArray(data)
    ? data
    : data && typeof data === "object" && Array.isArray((data as { memos?: unknown }).memos)
      ? (data as { memos: unknown[] }).memos
      : null;
  if (!list) throw new Error("无法识别的 JSON 结构：需要 mote 导出文件或包含 memos 数组");

  const items: ImportItem[] = [];
  for (const raw of list) {
    if (!raw || typeof raw !== "object") continue;
    const obj = raw as Record<string, unknown>;
    const contentRaw = obj.content ?? obj.text ?? obj.body;
    if (typeof contentRaw !== "string" || !contentRaw.trim()) continue;
    const createdAt = parseTime(obj.createdAt ?? obj.created_at ?? obj.createTime ?? obj.time);
    const updatedAt = parseTime(obj.updatedAt ?? obj.updated_at ?? obj.updateTime);
    const pinnedAt = obj.pinnedAt ? (parseTime(obj.pinnedAt) ?? createdAt ?? Date.now()) : obj.pinned === true ? (createdAt ?? Date.now()) : null;
    const archivedAt = obj.archivedAt ? (parseTime(obj.archivedAt) ?? updatedAt ?? Date.now()) : obj.archived === true ? (updatedAt ?? Date.now()) : null;
    const tags = Array.isArray(obj.tags)
      ? obj.tags.filter((t): t is string => typeof t === "string" && t.trim().length > 0)
      : undefined;
    items.push({
      content: contentRaw.replace(/\r\n?/g, "\n").trim(),
      createdAt,
      updatedAt,
      pinnedAt,
      archivedAt,
      tags,
    });
  }
  return items;
}

/** 递归把 flomo 导出的 HTML 片段转回干净 Markdown */
function htmlNodeToMarkdown(node: Node, listCtx?: { ordered: boolean; index: number }): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.textContent ?? "").replace(/\u00a0/g, " ");
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return "";
  const el = node as HTMLElement;
  const tag = el.tagName.toLowerCase();

  if (tag === "br") return "\n";
  if (tag === "hr") return "\n---\n";

  if (tag === "ul" || tag === "ol") {
    const ordered = tag === "ol";
    const lines: string[] = [];
    let idx = 1;
    for (const child of Array.from(el.children)) {
      if (child.tagName.toLowerCase() === "li") {
        lines.push(htmlNodeToMarkdown(child, { ordered, index: idx++ }));
      }
    }
    return "\n" + lines.join("\n") + "\n";
  }

  if (tag === "li") {
    const inner = Array.from(el.childNodes)
      .map((c) => htmlNodeToMarkdown(c))
      .join("")
      .trim()
      .replace(/\n/g, "\n  ");
    const prefix = listCtx?.ordered ? `${listCtx.index}. ` : "- ";
    return `${prefix}${inner}`;
  }

  const childrenText = () =>
    Array.from(el.childNodes)
      .map((c) => htmlNodeToMarkdown(c))
      .join("");

  if (tag === "p" || tag === "div") {
    const inner = childrenText().trim();
    return inner ? `${inner}\n\n` : "";
  }
  if (tag === "blockquote") {
    const inner = childrenText().trim();
    return inner ? inner.split("\n").map((l) => `> ${l}`).join("\n") + "\n\n" : "";
  }
  if (tag === "pre") {
    const code = el.textContent ?? "";
    return `\n\`\`\`\n${code.replace(/\n$/, "")}\n\`\`\`\n\n`;
  }
  if (tag === "code") {
    return `\`${el.textContent ?? ""}\``;
  }
  if (tag === "strong" || tag === "b") {
    const inner = childrenText().trim();
    return inner ? `**${inner}**` : "";
  }
  if (tag === "em" || tag === "i") {
    const inner = childrenText().trim();
    return inner ? `*${inner}*` : "";
  }
  if (tag === "del" || tag === "s") {
    const inner = childrenText().trim();
    return inner ? `~~${inner}~~` : "";
  }
  if (tag === "img") {
    const src = el.getAttribute("src")?.trim();
    if (!src) return "";
    const alt = (el.getAttribute("alt") ?? "图片").trim().replace(/[\[\]]/g, "");
    return `![${alt}](${src})`;
  }
  if (tag === "a") {
    const href = el.getAttribute("href")?.trim();
    const inner = childrenText().trim();
    if (!href) return inner;
    if (!inner || inner === href) return href;
    return `[${inner}](${href})`;
  }
  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    const inner = childrenText().trim();
    return inner ? `${"#".repeat(level)} ${inner}\n\n` : "";
  }
  return childrenText();
}

/** 解析 flomo 导出的 HTML 文件（包含多个 .memo 块） */
export function parseFlomoHtml(html: string): ImportItem[] {
  const doc = new DOMParser().parseFromString(html, "text/html");
  const memoEls = Array.from(doc.querySelectorAll(".memo"));
  if (!memoEls.length) {
    throw new Error("未在 HTML 中找到 flomo 的 .memo 节点，请确认上传的是 flomo 导出的 HTML 文件");
  }
  const items: ImportItem[] = [];
  for (const el of memoEls) {
    const timeText = el.querySelector(".time")?.textContent?.trim();
    const contentEl = el.querySelector(".content");
    if (!contentEl) continue;
    let md = htmlNodeToMarkdown(contentEl)
      .replace(/\r\n?/g, "\n")
      .replace(/[ \t]+\n/g, "\n")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
    // 兼容 flomo .files 附件区块（图片 / 音频 / 文件链接）
    const filesEl = el.querySelector(".files");
    if (filesEl) {
      const fileLines: string[] = [];
      for (const img of Array.from(filesEl.querySelectorAll("img"))) {
        const src = img.getAttribute("src")?.trim();
        if (src) fileLines.push(`![图片](${src})`);
      }
      for (const link of Array.from(filesEl.querySelectorAll("a[href]"))) {
        const href = link.getAttribute("href")?.trim();
        const label = link.textContent?.trim() || href;
        if (href && !fileLines.some((l) => l.includes(href))) fileLines.push(`[${label}](${href})`);
      }
      if (fileLines.length) md = md ? `${md}\n\n${fileLines.join("\n")}` : fileLines.join("\n");
    }
    if (!md) continue;
    items.push({
      content: md,
      createdAt: parseTime(timeText),
    });
  }
  return items;
}

/** 解析单个 Markdown 文本：自动识别 mote 导出分段格式，或按单篇 Markdown（支持基础 YAML frontmatter）解析 */
export function parseMarkdownImport(text: string, fallbackTime?: number): ImportItem[] {
  const normalized = text.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").trim();
  if (!normalized) return [];

  // 检测 mote 导出格式：多条以 "---\n\n## <ISO时间>" 分隔
  const sectionRe = /^---\n+##\s+([^\n]+)\n+/gm;
  const matches = [...normalized.matchAll(sectionRe)];
  if (matches.length > 0 && (normalized.startsWith("# Memos 导出") || matches.every((m) => parseTime(m[1]) !== undefined))) {
    const items: ImportItem[] = [];
    for (let i = 0; i < matches.length; i++) {
      const m = matches[i];
      const start = (m.index ?? 0) + m[0].length;
      const end = i + 1 < matches.length ? (matches[i + 1].index ?? normalized.length) : normalized.length;
      let body = normalized.slice(start, end).trim();
      const createdAt = parseTime(m[1]);
      let pinnedAt: number | null = null;
      const extraTags: string[] = [];

      // 剥离 mote 导出附带的元信息行（tags: / pinned:）
      const lines = body.split("\n");
      let idx = 0;
      while (idx < lines.length) {
        const line = lines[idx].trim();
        if (!line) {
          idx++;
          continue;
        }
        if (/^tags:\s+/i.test(line)) {
          const rest = line.replace(/^tags:\s+/i, "").trim();
          for (const token of rest.split(/\s+/)) {
            if (token.startsWith("#")) extraTags.push(token.slice(1));
          }
          idx++;
          continue;
        }
        if (/^pinned:\s*true$/i.test(line)) {
          pinnedAt = createdAt ?? Date.now();
          idx++;
          continue;
        }
        if (/^(?:id|updatedAt|source|visibility|archived):\s+/i.test(line)) {
          idx++;
          continue;
        }
        break;
      }
      body = lines.slice(idx).join("\n").trim();
      if (!body) continue;
      for (const t of extraTags) body = appendTagToContent(body, t);
      items.push({ content: body, createdAt, pinnedAt });
    }
    if (items.length) return items;
  }

  // 普通单篇 .md：支持简单 YAML frontmatter（date/created/tags）
  let body = normalized;
  let createdAt = fallbackTime;
  const fm = body.match(/^---\n([\s\S]*?)\n---\n*/);
  if (fm) {
    const meta = fm[1];
    body = body.slice(fm[0].length).trim();
    const dateLine = meta.match(/^(?:created|date|createdAt|created_at):\s*(.+)$/im);
    if (dateLine) createdAt = parseTime(dateLine[1].replace(/^["']|["']$/g, "")) ?? createdAt;
    const inlineTags = meta.match(/^tags:\s*\[([^\]]+)\]/im);
    if (inlineTags) {
      for (const raw of inlineTags[1].split(",")) {
        const clean = raw.trim().replace(/^["'#]+|["']+$/g, "");
        if (clean) body = appendTagToContent(body, clean);
      }
    } else {
      // 兼容 Obsidian / Logseq 常见的多行 YAML tags 列表
      const blockTags = meta.match(/^tags:\s*\n((?:[ \t]*-\s+.+\n?)+)/im);
      if (blockTags) {
        for (const line of blockTags[1].split("\n")) {
          const item = line.replace(/^[ \t]*-\s+/, "").trim().replace(/^["'#]+|["']+$/g, "");
          if (item) body = appendTagToContent(body, item);
        }
      }
    }
  }
  return body ? [{ content: body, createdAt }] : [];
}

/** 统一解析用户选择的一个或多个导入文件 */
export async function parseImportFiles(files: File[]): Promise<ParsedImport> {
  if (!files.length) throw new Error("请选择要导入的文件");
  const items: ImportItem[] = [];
  const warnings: string[] = [];
  const labels = new Set<string>();

  for (const file of files) {
    const name = file.name.toLowerCase();
    const text = await file.text();
    if (name.endsWith(".json")) {
      labels.add("JSON");
      items.push(...parseJsonImport(text));
    } else if (name.endsWith(".html") || name.endsWith(".htm")) {
      labels.add("flomo HTML");
      items.push(...parseFlomoHtml(text));
    } else if (name.endsWith(".md") || name.endsWith(".markdown") || name.endsWith(".txt")) {
      labels.add("Markdown");
      items.push(...parseMarkdownImport(text, file.lastModified || undefined));
    } else {
      warnings.push(`已跳过不支持的文件：${file.name}`);
    }
  }

  return {
    items,
    formatLabel: [...labels].join(" + ") || "未知格式",
    warnings,
  };
}
