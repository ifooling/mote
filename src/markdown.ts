import { marked } from "marked";
import DOMPurify from "dompurify";
import { markedHighlight } from "marked-highlight";
import { normalizeTag, TAG_RE, TRAILING_PUNCT } from "../shared/tags";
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
      a.href = `#tag=${encodeURIComponent(tag)}`;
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

/** 把命中的搜索词包成 <mark>（跳过代码块） */
function highlight(root: HTMLElement, terms: string[]) {
  const words = [...new Set(terms.map((t) => t.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);
  if (!words.length) return;
  const re = new RegExp(words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "gi");
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode: (node) =>
      node.parentElement?.closest("code, pre, .mermaid-fig") ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_ACCEPT,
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

/** Callout 类型：颜色和图标由 CSS 按 callout-<type> 决定，这里只负责语义和默认标题 */
const CALLOUTS: Record<string, { label: string; icon: string }> = {
  note: { label: "笔记", icon: "\u270E" },
  info: { label: "信息", icon: "\u2139" },
  tip: { label: "提示", icon: "\u2726" },
  success: { label: "成功", icon: "\u2713" },
  warning: { label: "警告", icon: "\u26A0" },
  danger: { label: "危险", icon: "\u2715" },
  error: { label: "错误", icon: "\u2715" },
  important: { label: "重要", icon: "\u2605" },
  quote: { label: "引用", icon: "\u275D" },
  example: { label: "示例", icon: "\u2261" },
};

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
    for (const n of lineNodes) title.append(n);
    // 第一行只写了 [!type] 时用类型名兜底
    if (!title.textContent?.trim()) title.textContent = CALLOUTS[type].label;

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
    box.style.setProperty("--callout-icon", `"${CALLOUTS[type].icon}"`);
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

export interface RenderOptions {
  /** 这条 memo 真正的标签；给了就只把这些渲染成标签块（划线里的 #include 之类不是标签） */
  tags?: string[];
  /** 正文里单独一行的「— 来源」也用小字样式（微信读书的章节点评、书评没有引用块） */
  fromLine?: boolean;
}

export function renderMarkdown(src: string, terms: string[] = [], opts: RenderOptions = {}): string {
  const html = marked.parse(src, { async: false }) as string;
  const clean = DOMPurify.sanitize(html, { RETURN_DOM: true }) as HTMLElement;
  decorateCallouts(clean);
  decorateQuotes(clean, Boolean(opts.fromLine));
  markMermaid(clean);
  decorateCodeBlocks(clean);
  linkifyTags(clean, opts.tags ? new Set(opts.tags) : undefined);
  replaceEmojis(clean);
  highlight(clean, terms);
  clean.querySelectorAll("a[href]:not(.tag)").forEach((a) => {
    a.setAttribute("target", "_blank");
    a.setAttribute("rel", "noopener noreferrer");
  });
  return clean.innerHTML;
}
