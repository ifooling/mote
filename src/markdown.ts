import { marked, type Token } from "marked";
import DOMPurify from "dompurify";
import { markedHighlight } from "marked-highlight";
import { normalizeTag, TAG_RE, TRAILING_PUNCT } from "../shared/tags";
import { ATTACHMENT_ID_RE, ATTACHMENT_URL_PREFIX } from "../shared/attachments";
import { EMOJI_RE, lookupEmoji } from "./emoji";
import { highlightCode } from "./highlight";

marked.setOptions({ gfm: true, breaks: true });
marked.use(
  markedHighlight({
    emptyLangClass: "hljs",
    langPrefix: "hljs language-",
    highlight(code, lang) {
      // mermaid 要保留源码给 src/mermaid.ts 读 textContent，不能包成 span
      if (lang === "mermaid") return code;
      // 不认识的语言返回原文，renderer 会自己转义
      return highlightCode(code, lang) ?? code;
    },
  }),
);

/** 在渲染后的 DOM 中把 #tag 文本替换为可点击的标签（跳过 code/pre/a 和图表） */
function linkifyTags(root: HTMLElement, allowed?: Set<string>) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const p = node.parentElement;
      if (p?.closest("code, pre, a, .mermaid-fig")) return NodeFilter.FILTER_REJECT;
      return node.nodeValue?.includes("#") ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);

  for (const node of nodes) {
    const text = node.nodeValue!;
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const m of text.matchAll(TAG_RE)) {
      const tag = normalizeTag(m[2]);
      if (!tag || (allowed && !allowed.has(tag))) continue;
      const start = m.index! + m[1].length;
      // 原文里标签的长度：# + 去掉尾部标点后的部分（标点留在标签外）
      const rawLen = 1 + m[2].replace(TRAILING_PUNCT, "").length;
      frag.append(text.slice(last, start));
      const a = document.createElement("a");
      a.className = "tag";
      a.dataset.tag = tag;
      // 保留当前 view 等 hash 参数；标签只替换 tag，退出归档状态并清掉旧 lens 参数
      const params = new URLSearchParams(location.hash.replace(/^#/, ""));
      params.delete("state");
      params.delete("lens");
      params.set("tag", tag);
      a.href = `#${params.toString()}`;
      a.textContent = text.slice(start, start + rawLen);
      frag.append(a);
      last = start + rawLen;
    }
    if (last === 0) continue;
    frag.append(text.slice(last));
    node.replaceWith(frag);
  }
}

/** 在渲染后的 DOM 中把 :shortcode: 替换为 Unicode Emoji（跳过 code/pre/a 和图表） */
function replaceEmojis(root: HTMLElement) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      const p = node.parentElement;
      if (p?.closest("code, pre, a, .mermaid-fig")) return NodeFilter.FILTER_REJECT;
      return node.nodeValue?.includes(":") ? NodeFilter.FILTER_ACCEPT : NodeFilter.FILTER_REJECT;
    },
  });
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);

  for (const node of nodes) {
    const text = node.nodeValue!;
    const replaced = text.replace(EMOJI_RE, (raw, name: string) => lookupEmoji(name) ?? raw);
    if (replaced !== text) node.nodeValue = replaced;
  }
}

/** 把命中的搜索词包成 <mark>（跳过代码块和标签胶囊） */
function highlight(root: HTMLElement, terms: string[]) {
  const words = [...new Set(terms.map((t) => t.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!words.length) return;
  const re = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gi");
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest("code, pre, .mermaid-fig, a.tag") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
  });
  const nodes: Text[] = [];
  while (walker.nextNode()) nodes.push(walker.currentNode as Text);
  for (const node of nodes) {
    const text = node.nodeValue!;
    re.lastIndex = 0;
    if (!re.test(text)) continue;
    re.lastIndex = 0;
    const frag = document.createDocumentFragment();
    let last = 0;
    for (const m of text.matchAll(re)) {
      frag.append(text.slice(last, m.index));
      const mark = document.createElement("mark");
      mark.textContent = m[0];
      frag.append(mark);
      last = m.index! + m[0].length;
    }
    frag.append(text.slice(last));
    node.replaceWith(frag);
  }
}

/** 把节点包进一个 span，放回原来的位置 */
function wrap(nodes: Node[], className: string) {
  if (!nodes.length) return;
  const span = document.createElement("span");
  span.className = className;
  nodes[0].parentNode!.insertBefore(span, nodes[0]);
  for (const n of nodes) span.appendChild(n);
}

/** 「— 来源」：破折号开头，后面有字 */
const FROM_RE = /^\s*(?:—{1,2}|―)\s*\S/u;

/** Callout 类型：颜色由 CSS 按 callout-<type> 决定，图标为与 Icons.tsx 同风格的 24x24 线性 SVG */
const CALLOUTS: Record<string, { label: string; svg: string }> = {
  note: {
    label: "笔记",
    svg: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/>',
  },
  info: {
    label: "信息",
    svg: '<circle cx="12" cy="12" r="9"/><path d="M12 16v-4"/><circle cx="12" cy="8" r=".7" fill="currentColor" stroke="none"/>',
  },
  tip: {
    label: "提示",
    svg: '<path d="M12 3l1.7 4.6L18.3 9.3l-4.6 1.7L12 15.6l-1.7-4.6L5.7 9.3l4.6-1.7Z"/><path d="M18.2 15.2l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7Z"/>',
  },
  success: {
    label: "成功",
    svg: '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.2 2.3 2.3 4.8-4.8"/>',
  },
  warning: {
    label: "警告",
    svg: '<path d="M10.3 4.4 2.7 17.5a2 2 0 0 0 1.7 3h15.2a2 2 0 0 0 1.7-3L13.7 4.4a2 2 0 0 0-3.4 0Z"/><path d="M12 9.5v4.5"/><circle cx="12" cy="17" r=".7" fill="currentColor" stroke="none"/>',
  },
  danger: {
    label: "危险",
    svg: '<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
  },
  error: {
    label: "错误",
    svg: '<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
  },
  important: {
    label: "重要",
    svg: '<path d="M12 3.5 14.6 8.8l5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9Z"/>',
  },
  quote: {
    label: "引用",
    svg: '<path d="M9.5 8.5H6a2 2 0 0 0-2 2v3a2 2 0 0 0 2 2h2.5v1a2.5 2.5 0 0 1-2.5 2.5"/><path d="M19.5 8.5H16a2 2 0 0 0-2 2v3a2 2 0 0 0 2 2h2.5v1a2.5 2.5 0 0 1-2.5 2.5"/>',
  },
  example: {
    label: "示例",
    svg: '<path d="M8 6h12"/><path d="M8 12h12"/><path d="M8 18h12"/><circle cx="4.5" cy="6" r=".8" fill="currentColor" stroke="none"/><circle cx="4.5" cy="12" r=".8" fill="currentColor" stroke="none"/><circle cx="4.5" cy="18" r=".8" fill="currentColor" stroke="none"/>',
  },
};

function createCalloutIcon(svgInner: string): HTMLSpanElement {
  const wrap = document.createElement("span");
  wrap.className = "callout-icon";
  wrap.setAttribute("aria-hidden", "true");
  wrap.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">${svgInner}</svg>`;
  return wrap;
}

/** 中文别名，`> [!注意]` 也能识别 */
const CALLOUT_ALIASES: Record<string, string> = {
  笔记: "note",
  信息: "info",
  提示: "tip",
  成功: "success",
  警告: "warning",
  注意: "warning",
  危险: "danger",
  错误: "error",
  重要: "important",
  引用: "quote",
  示例: "example",
};

/** `[!type]` 或 `[!中文]`，后面可选 -/+ 折叠标记（只识别，不实现折叠交互） */
const CALLOUT_RE = /^\s*\[!([\w\u4e00-\u9fa5]+)\]([+-]?)\s*/u;

/** 段落第一行（到 <br> 之前）的节点 */
function firstLineNodes(p: Element): Node[] {
  const out: Node[] = [];
  for (const n of Array.from(p.childNodes)) {
    if ((n as Element).tagName === "BR") break;
    out.push(n);
  }
  return out;
}

/** 从头吃掉 len 个字符（只应在单个文本节点内使用） */
function consumePrefix(nodes: Node[], len: number) {
  let left = len;
  for (const n of nodes) {
    if (left <= 0) break;
    if (n.nodeType !== Node.TEXT_NODE) continue;
    const text = n as Text;
    const take = Math.min(left, text.nodeValue?.length ?? 0);
    text.nodeValue = (text.nodeValue ?? "").slice(take);
    left -= take;
  }
}

/**
 * Obsidian 风格 Callout：
 *   > [!note] 标题
 *   > 正文
 * 转成 <div class="callout callout-note"><div class="callout-title">…</div><div class="callout-body">…</div></div>
 * 未知类型保持普通引用块。折叠标记 -/+ 会被忽略（内容始终展开）。
 */
function decorateCallouts(root: HTMLElement) {
  for (const bq of Array.from(root.querySelectorAll("blockquote"))) {
    const first = bq.firstElementChild;
    if (!first || first.tagName !== "P") continue;
    const lineNodes = firstLineNodes(first);
    const m = CALLOUT_RE.exec(lineNodes.map((n) => n.textContent ?? "").join(""));
    if (!m) continue;
    const key = m[1].toLowerCase();
    const type = CALLOUT_ALIASES[key] ?? (CALLOUTS[key] ? key : null);
    if (!type) continue;
    // 标记必须在第一个文本节点里，跨了 **加粗** 之类的行内元素时不动它，宁可当普通引用
    const firstText = lineNodes[0];
    if (!firstText || firstText.nodeType !== Node.TEXT_NODE || (firstText.nodeValue?.length ?? 0) < m[0].length) continue;
    consumePrefix(lineNodes, m[0].length);

    const nodes = Array.from(first.childNodes);
    const br = nodes.findIndex((n) => (n as Element).tagName === "BR");

    const title = document.createElement("div");
    title.className = "callout-title";
    title.append(createCalloutIcon(CALLOUTS[type].svg));
    const titleText = document.createElement("span");
    titleText.className = "callout-title-text";
    for (const n of lineNodes) titleText.append(n);
    // 第一行只写了 [!type] 时用类型名兜底
    if (!titleText.textContent?.trim()) titleText.textContent = CALLOUTS[type].label;
    title.append(titleText);

    const body = document.createElement("div");
    body.className = "callout-body";
    if (br >= 0) {
      const rest = nodes.slice(br + 1);
      if (rest.length) {
        const p = document.createElement("p");
        for (const n of rest) p.append(n);
        body.append(p);
      }
    }
    for (const el of Array.from(bq.children)) if (el !== first) body.append(el);

    const box = document.createElement("div");
    box.className = `callout callout-${type}`;
    box.append(title);
    if (body.childNodes.length) box.append(body);
    bq.replaceWith(box);
  }
}

/** 给 ```mermaid 代码块套一层容器，实际图表在挂载后由 src/mermaid.ts 渲染 */
function markMermaid(root: HTMLElement) {
  for (const code of Array.from(root.querySelectorAll("pre > code.language-mermaid"))) {
    const pre = code.parentElement;
    if (!pre || pre.parentElement?.classList.contains("mermaid-fig")) continue;
    const fig = document.createElement("div");
    fig.className = "mermaid-fig";
    pre.before(fig);
    fig.append(pre);
    pre.classList.add("mermaid-block");
  }
}

/** 给代码块加语言标签和复制按钮；mermaid 块留给 src/mermaid.ts 处理 */
function decorateCodeBlocks(root: HTMLElement) {
  for (const pre of Array.from(root.querySelectorAll("pre"))) {
    if (pre.classList.contains("mermaid-block") || pre.parentElement?.classList.contains("code-block")) continue;
    const code = pre.querySelector("code");
    const lang = code?.className.match(/\blanguage-(\S+)/)?.[1] ?? "";
    const box = document.createElement("div");
    box.className = "code-block";
    if (lang) box.dataset.lang = lang;
    pre.before(box);
    box.append(pre);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "code-copy";
    btn.textContent = "复制";
    btn.setAttribute("aria-label", "复制代码");
    box.append(btn);
  }
}

/**
 * 引用块：最后一段最后一行以「— 」开头的是来源行（marked 把同段里的换行转成 <br>），
 * 加上 quote-from；其余是摘抄正文，加上 quote-text。
 * 有来源行的块再加 quote-excerpt，用摘抄样式（衬线 + 大引号）；普通引用走轻量样式。
 */
function decorateQuotes(root: HTMLElement, fromLine: boolean) {
  if (fromLine) {
    for (const p of Array.from(root.children)) {
      if (p.tagName === "P" && !p.querySelector("br") && FROM_RE.test(p.textContent ?? "")) p.classList.add("quote-from", "loose");
    }
  }
  root.querySelectorAll("blockquote").forEach((bq) => {
    for (const p of Array.from(bq.children)) {
      if (p.tagName !== "P") continue;
      const nodes = Array.from(p.childNodes);
      let br = -1;
      for (let i = nodes.length - 1; i >= 0; i--) {
        if ((nodes[i] as Element).tagName === "BR") {
          br = i;
          break;
        }
      }
      const tail = nodes.slice(br + 1);
      const isSource = p === bq.lastElementChild && FROM_RE.test(tail.map((n) => n.textContent ?? "").join(""));
      if (isSource && br < 0) {
        p.classList.add("quote-from"); // 整段都是来源
        continue;
      }
      wrap(isSource ? nodes.slice(0, br) : nodes, "quote-text");
      if (isSource) {
        nodes[br].remove();
        wrap(tail, "quote-from");
      }
    }
    // 只有带「— 来源」的才是摘抄，才用大引号 + 衬线体；普通引用走轻量样式
    if (bq.querySelector(".quote-from")) bq.classList.add("quote-excerpt");
  });
}

/**
 * 任务列表（GFM）：
 * - 给每个 task checkbox 写入 data-task-index 序号；interactive=true 时移除 disabled 允许直接点击
 * - 给对应 <li> 加上 task-item / task-done 类，并把紧凑列表中的行内正文包进 .task-text，
 *   这样父任务完成时的删除线不会误伤嵌套子列表
 */
function decorateTasks(root: HTMLElement, interactive: boolean) {
  const boxes = Array.from(
    root.querySelectorAll<HTMLInputElement>('li > input[type="checkbox"], li > p:first-child > input[type="checkbox"]'),
  ).filter((el) => !el.closest("code, pre, .mermaid-fig"));

  boxes.forEach((cb, index) => {
    cb.dataset.taskIndex = String(index);
    if (interactive) cb.removeAttribute("disabled");
    const li = cb.closest("li");
    if (!li) return;
    li.classList.add("task-item");
    if (cb.checked) li.classList.add("task-done");
    const parent = cb.parentElement;
    if (parent === li || (parent?.tagName === "P" && parent.parentElement === li)) {
      const inline: Node[] = [];
      let cur = cb.nextSibling;
      while (cur) {
        if (cur.nodeType === Node.ELEMENT_NODE) {
          const tag = (cur as Element).tagName;
          if (tag === "UL" || tag === "OL") break;
        }
        inline.push(cur);
        cur = cur.nextSibling;
      }
      // 去掉 marked 留在复选框后的前导空格，避免删除线在第一个字前面多出一截横线
      if (inline.length && inline[0].nodeType === Node.TEXT_NODE) {
        const t = inline[0] as Text;
        t.nodeValue = (t.nodeValue ?? "").replace(/^[ \t]+/, "");
      }
      if (inline.length) wrap(inline, "task-text");
    }
  });
}

/** 从 marked.lexer AST 中按渲染顺序收集所有真正的 GFM 任务项状态 */
function collectAstTasks(tokens: readonly Token[], out: boolean[] = []): boolean[] {
  for (const t of tokens) {
    if (t.type === "list") {
      for (const item of t.items) {
        if (item.task) out.push(Boolean(item.checked));
        if (item.tokens?.length) collectAstTasks(item.tokens, out);
      }
    } else if ("tokens" in t && Array.isArray(t.tokens) && t.type !== "code" && t.type !== "html") {
      collectAstTasks(t.tokens, out);
    }
  }
  return out;
}

/** 与 marked 的 GFM task 规则一致：支持引用块、缩进、有序/无序列表，且 ] 后必须有空格+非空字符 */
const TASK_LINE_RE = /^((?:[ \t]*>[ \t]?)*[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[)([ xX])(\] +\S)/;
const FENCE_OPEN_RE = /^(?:[ \t]*>[ \t]?)*[ \t]*(`{3,}|~{3,})/;

/**
 * 精准翻转 Markdown 原文中第 taskIndex 个任务项的勾选状态（只改 [ ] / [x] 单个字符）。
 * 会跳过围栏代码块与顶层缩进代码块，并与 marked.lexer 的 AST 任务列表逐一核对，避免任何错位误改。
 */
export function toggleTaskInMarkdown(src: string, taskIndex: number, expectedTotal?: number): string | null {
  const topTokens = marked.lexer(src);
  const astTasks = collectAstTasks(topTokens);
  if (taskIndex < 0 || taskIndex >= astTasks.length) return null;
  if (expectedTotal !== undefined && astTasks.length !== expectedTotal) return null;

  // 定位顶层 code / html 块的区间，跳过缩进代码块与原始 HTML 块内的假任务语法
  const skipRanges: [number, number][] = [];
  let cursor = 0;
  for (const tok of topTokens) {
    const raw = tok.raw ?? "";
    if (!raw) continue;
    const at = src.indexOf(raw, cursor);
    if (at < 0) continue;
    if (tok.type === "code" || tok.type === "html") skipRanges.push([at, at + raw.length]);
    cursor = at + raw.length;
  }
  const inSkipRange = (pos: number) => skipRanges.some(([s, e]) => pos >= s && pos < e);

  // 逐行扫描原文记录所有任务行，追踪围栏代码块（包括引用块内的围栏）
  const matches: { pos: number; checked: boolean }[] = [];
  let fenceChar = "";
  let fenceLen = 0;
  let lineStart = 0;

  while (lineStart <= src.length) {
    const nl = src.indexOf("\n", lineStart);
    const lineEnd = nl < 0 ? src.length : nl;
    const line = src.slice(lineStart, lineEnd).replace(/\r$/, "");

    if (!inSkipRange(lineStart)) {
      if (fenceChar) {
        const closeRe = new RegExp(`^(?:[ \\t]*>[ \\t]?)*[ \\t]*${fenceChar}{${fenceLen},}[ \\t]*$`);
        if (closeRe.test(line)) {
          fenceChar = "";
          fenceLen = 0;
        }
      } else {
        const fm = FENCE_OPEN_RE.exec(line);
        if (fm) {
          const mark = fm[1];
          // 反引号围栏的 info string 不能包含反引号
          const rest = line.slice(fm[0].length);
          if (mark[0] !== "`" || !rest.includes("`")) {
            fenceChar = mark[0];
            fenceLen = mark.length;
          }
        } else {
          const tm = TASK_LINE_RE.exec(line);
          if (tm) {
            matches.push({ pos: lineStart + tm[1].length, checked: tm[2] !== " " });
          }
        }
      }
    }

    if (nl < 0) break;
    lineStart = nl + 1;
  }

  // 与 AST 结果 1:1 校验，确保绝不改错位置
  if (matches.length !== astTasks.length) return null;
  for (let i = 0; i < astTasks.length; i++) {
    if (matches[i].checked !== astTasks[i]) return null;
  }

  const target = matches[taskIndex];
  const nextChar = target.checked ? " " : "x";
  return src.slice(0, target.pos) + nextChar + src.slice(target.pos + 1);
}

export interface RenderOptions {
  /** 这条 memo 真正的标签；给了就只把这些渲染成标签块（划线里的 #include 之类不是标签） */
  tags?: string[];
  /** 正文里单独一行的「— 来源」也用小字样式（微信读书的章节点评、书评没有引用块） */
  fromLine?: boolean;
  /** 允许直接点击任务列表复选框（仅可编辑的私人 memo 卡片开启） */
  interactiveTasks?: boolean;
  /** 把正文里的附件图片换成访客可访问的地址（公开页 / 分享页） */
  attachmentUrl?: (id: string) => string;
}

/** 给表格套一层可横向滚动的圆角容器，避免多列表格在窄屏下被挤压 */
function decorateTables(root: HTMLElement) {
  for (const table of Array.from(root.querySelectorAll("table"))) {
    if (table.parentElement?.classList.contains("table-wrap")) continue;
    const wrap = document.createElement("div");
    wrap.className = "table-wrap";
    table.before(wrap);
    wrap.append(table);
  }
}

export function renderMarkdown(src: string, terms: string[] = [], opts: RenderOptions = {}): string {
  const html = marked.parse(src, { async: false }) as string;
  const clean = DOMPurify.sanitize(html, { RETURN_DOM: true }) as HTMLElement;
  // 正文里的图片：公开页换成访客可用的地址，并让所有图片懒加载
  clean.querySelectorAll("img").forEach((img) => {
    img.setAttribute("loading", "lazy");
    const src = img.getAttribute("src") ?? "";
    if (!src.startsWith(ATTACHMENT_URL_PREFIX)) return;
    const id = src.slice(ATTACHMENT_URL_PREFIX.length);
    if (!ATTACHMENT_ID_RE.test(id)) return;
    // 标记一下，卡片上可以点开大图
    img.classList.add("att-inline-img");
    if (opts.attachmentUrl) img.setAttribute("src", opts.attachmentUrl(id));
  });
  decorateCallouts(clean);
  decorateQuotes(clean, Boolean(opts.fromLine));
  markMermaid(clean);
  decorateCodeBlocks(clean);
  decorateTables(clean);
  linkifyTags(clean, opts.tags ? new Set(opts.tags) : undefined);
  replaceEmojis(clean);
  decorateTasks(clean, Boolean(opts.interactiveTasks));
  highlight(clean, terms);
  clean.querySelectorAll("a[href]:not(.tag)").forEach((a) => {
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noopener noreferrer");
  });
  return clean.innerHTML;
}
