import { syntaxTree } from "@codemirror/language";
import { RangeSetBuilder, type Extension } from "@codemirror/state";
import {
  Decoration,
  EditorView,
  ViewPlugin,
  WidgetType,
  type DecorationSet,
  type ViewUpdate,
} from "@codemirror/view";
import type { SyntaxNode } from "@lezer/common";
import { TAG_RE, TRAILING_PUNCT, normalizeTag } from "../../shared/tags";
import { lookupEmoji } from "../emoji";

/**
 * Markdown 所见即所得（Obsidian live preview 式）：
 * 文档内容始终是原始 Markdown，这里只是按选区给视图加装饰。
 * - 选区所在的行（正在编辑的块）保持源码，标记可见
 * - 其它行收起语法标记，用 mark / replace / widget 呈现排版
 * 因此保存、搜索、导出、分享等链路完全不用改。
 */
export interface LivePreviewConfig {
  /** 待上传图片的本地 blob 地址（正文里存的是上传后才会存在的 /api/attachments/<id>） */
  pendingPreview: (url: string) => string | undefined;
  /** 正文里的图片被删掉时通知编辑器回收待上传文件 */
  onImageRemoved: (url: string) => void;
}

interface DecoItem {
  from: number;
  to: number;
  deco: Decoration;
}

const HEADING_RE = /^ATXHeading([1-6])$/;

/** 行内标记：父节点负责样式，标记节点自己负责收起 */
const INLINE_STYLES: Record<string, { marker: string; cls: string }> = {
  StrongEmphasis: { marker: "EmphasisMark", cls: "cm-md-strong" },
  Emphasis: { marker: "EmphasisMark", cls: "cm-md-em" },
  Strikethrough: { marker: "StrikethroughMark", cls: "cm-md-strike" },
  InlineCode: { marker: "CodeMark", cls: "cm-md-code" },
};

/** 这些祖先里的 # 不是标签（与 markdown.ts 的 linkifyTags 规则对齐） */
const TAG_SKIP = new Set([
  "InlineCode",
  "FencedCode",
  "CodeBlock",
  "Link",
  "Image",
  "URL",
  "HTMLBlock",
  "HTMLTag",
  "Comment",
  "ProcessingInstruction",
]);

/** 只处理行内 `![alt](url)`；引用式图片保持源码 */
const IMAGE_RE = /^!\[([^\]]*)\]\(\s*(?:<([^>]*)>|([^\s)]*))(?:\s+["'][^"']*["'])?\s*\)$/;

function headingLevel(name: string): number | null {
  const m = HEADING_RE.exec(name);
  return m ? Number(m[1]) : null;
}

function hasAncestor(node: SyntaxNode | null, names: Set<string>): boolean {
  for (let n = node; n; n = n.parent) if (names.has(n.name)) return true;
  return false;
}

/** 强调 / 行内代码的实际内容区间（不含两侧标记） */
function contentSpan(node: SyntaxNode, markerName: string): [number, number] {
  let from = node.from;
  let to = node.to;
  for (let ch = node.firstChild; ch; ch = ch.nextSibling) {
    if (ch.name !== markerName) continue;
    if (ch.from === from) from = ch.to;
    else if (ch.to === to) to = ch.from;
  }
  return [from, to];
}

/** `[文字](url)` 里文字部分的区间 */
function linkTextSpan(node: SyntaxNode): [number, number] | null {
  const marks: SyntaxNode[] = [];
  for (let ch = node.firstChild; ch; ch = ch.nextSibling) if (ch.name === "LinkMark") marks.push(ch);
  if (marks.length < 2) return null;
  return [marks[0].to, marks[1].from];
}

export function livePreview(config: LivePreviewConfig): Extension {
  return ViewPlugin.fromClass(
    class {
      decorations: DecorationSet = Decoration.none;
      atomic: DecorationSet = Decoration.none;

      constructor(view: EditorView) {
        this.rebuild(view);
      }

      rebuild(view: EditorView) {
        const { decorations, atomic } = buildDecorations(view, config);
        this.decorations = decorations;
        this.atomic = atomic;
      }

      update(u: ViewUpdate) {
        if (u.docChanged || u.selectionSet) this.rebuild(u.view);
      }
    },
    {
      decorations: (plugin) => plugin.decorations,
      // 隐藏的标记是原子区间：光标不会停在不可见的 ** / # 里
      provide: (plugin) =>
        EditorView.atomicRanges.of((view) => view.plugin(plugin)?.atomic ?? Decoration.none),
    },
  );
}

function buildDecorations(
  view: EditorView,
  config: LivePreviewConfig,
): { decorations: DecorationSet; atomic: DecorationSet } {
  const { state } = view;
  const doc = state.doc;
  const tree = syntaxTree(state);
  const items: DecoItem[] = [];
  const atomicItems: DecoItem[] = [];
  const lineClasses = new Map<number, string[]>();

  // 选区覆盖到的行保持 Markdown 源码，其余行收起标记
  const activeLines = new Set<number>();
  for (const range of state.selection.ranges) {
    const first = doc.lineAt(range.from).number;
    const last = doc.lineAt(range.to).number;
    for (let n = first; n <= last; n++) activeLines.add(n);
  }
  const isActive = (pos: number) => activeLines.has(doc.lineAt(pos).number);
  /** 跨行的行内节点（强调、链接）只要有一行在选区里，就整段露出源码 */
  const isNodeActive = (node: SyntaxNode) => {
    const first = doc.lineAt(node.from).number;
    const last = doc.lineAt(Math.max(node.from, node.to - 1)).number;
    for (let n = first; n <= last; n++) if (activeLines.has(n)) return true;
    return false;
  };

  const addLine = (pos: number, ...classes: string[]) => {
    const from = doc.lineAt(pos).from;
    const list = lineClasses.get(from) ?? [];
    for (const cls of classes) if (cls && !list.includes(cls)) list.push(cls);
    lineClasses.set(from, list);
  };

  const addMark = (from: number, to: number, cls: string) => {
    if (from >= to) return;
    items.push({ from, to, deco: Decoration.mark({ class: cls }) });
  };

  const addReplace = (from: number, to: number, widget?: WidgetType) => {
    if (from >= to) return;
    const deco = Decoration.replace(widget ? { widget } : {});
    items.push({ from, to, deco });
    // mark 装饰不参与原子区间，只有真正被换掉的范围才需要
    atomicItems.push({ from, to, deco });
  };

  /** 收起一个标记；spaces=true 时连标记后的空白一起吃掉 */
  const hideNode = (node: SyntaxNode, spaces = false) => {
    let to = node.to;
    if (spaces) {
      while (to < doc.length) {
        const ch = doc.sliceString(to, to + 1);
        if (ch !== " " && ch !== "\t") break;
        to++;
      }
    }
    addReplace(node.from, to);
  };

  /** 返回 false 时不再遍历子树（图片整段已经换成 widget，内部的 alt 标记不需要再装饰） */
  const visit = (node: SyntaxNode): boolean | void => {
    const name = node.name;
    const level = headingLevel(name);
    if (level) {
      addLine(node.from, `cm-md-h${level}`);
      return;
    }

    switch (name) {
      case "HeaderMark": {
        // Setext 标题（=== / ---）暂不处理，避免把下划线行藏掉
        const parent = node.parent;
        if (parent && headingLevel(parent.name) && !isActive(node.from)) hideNode(node, true);
        return;
      }
      case "Blockquote": {
        const first = doc.lineAt(node.from).number;
        const last = doc.lineAt(Math.max(node.from, node.to - 1)).number;
        const firstLine = doc.line(first);
        // 与 markdown.ts 的 CALLOUT_RE 保持同样宽松的识别，颜色统一走 accent
        const callout = /^[ \t]*(?:>[ \t]?)*\[![\w\u4e00-\u9fa5]+\]/.test(firstLine.text);
        for (let n = first; n <= last; n++) {
          const classes = ["cm-md-quote"];
          if (n === first) classes.push("cm-md-quote-first");
          if (n === last) classes.push("cm-md-quote-last");
          if (callout) classes.push("cm-md-callout");
          addLine(doc.line(n).from, ...classes);
        }
        if (callout) {
          const at = firstLine.text.indexOf("[!");
          const end = at >= 0 ? firstLine.text.indexOf("]", at) : -1;
          if (at >= 0 && end > at) addMark(firstLine.from + at, firstLine.from + end + 1, "cm-md-callout-mark");
        }
        return;
      }
      case "QuoteMark": {
        // 引用块是一个整体：任意一行在选区里，就整块露出 >
        let block: SyntaxNode | null = node.parent;
        while (block && block.name !== "Blockquote") block = block.parent;
        if (!block || !isNodeActive(block)) hideNode(node, true);
        return;
      }
      case "ListMark": {
        // 任务列表在卡片上不显示项目符号/序号，编辑器里也收起
        const taskItem = Boolean(node.parent?.getChild("Task"));
        const text = doc.sliceString(node.from, node.to);
        if (taskItem) {
          if (isActive(node.from)) addMark(node.from, node.to, "cm-md-listmark");
          else hideNode(node, true);
        } else if (/^[-*+]$/.test(text)) {
          if (isActive(node.from)) addMark(node.from, node.to, "cm-md-listmark");
          else addReplace(node.from, node.to, new TextWidget("•", "cm-md-bullet", true));
        } else {
          addMark(node.from, node.to, "cm-md-listnum");
        }
        return;
      }
      case "TaskMarker": {
        const checked = doc.sliceString(node.from + 1, node.to - 1).toLowerCase() === "x";
        if (!isActive(node.from)) addReplace(node.from, node.to, new TaskWidget(checked));
        if (checked) {
          const line = doc.lineAt(node.from);
          addMark(node.to, line.to, "cm-md-task-done");
        }
        return;
      }
      case "EmphasisMark": {
        const parent = node.parent;
        if (parent && (parent.name === "StrongEmphasis" || parent.name === "Emphasis") && !isNodeActive(parent)) hideNode(node);
        return;
      }
      case "StrikethroughMark": {
        const parent = node.parent;
        if (parent && parent.name === "Strikethrough" && !isNodeActive(parent)) hideNode(node);
        return;
      }
      case "CodeMark": {
        const parent = node.parent;
        if (parent && parent.name === "InlineCode" && !isNodeActive(parent)) hideNode(node);
        return;
      }
      case "LinkMark":
      case "URL":
      case "LinkTitle": {
        // 只收起行内链接 [文字](url)；引用式链接 [文字][ref] 保持源码
        const parent = node.parent;
        if (parent && parent.name === "Link" && parent.getChild("URL") && !isNodeActive(parent)) hideNode(node);
        return;
      }
      case "Link": {
        if (!node.getChild("URL")) return;
        const span = linkTextSpan(node);
        if (span) addMark(span[0], span[1], "cm-md-link");
        return;
      }
      case "Image": {
        const text = doc.sliceString(node.from, node.to);
        const m = IMAGE_RE.exec(text);
        const url = (m?.[2] ?? m?.[3] ?? "").trim();
        if (!url || /^(?:javascript|vbscript|file):/i.test(url) || /^data:(?!image\/)/i.test(url)) return false;
        if (isActive(node.from)) {
          addMark(node.from, node.to, "cm-md-image-src");
          return false;
        }
        addReplace(node.from, node.to, new ImageWidget(url, m?.[1] ?? "", config.pendingPreview(url), config));
        return false;
      }
      case "Emoji": {
        // 卡片不会替换链接 / 代码里的短代码，编辑器保持一致
        if (hasAncestor(node, TAG_SKIP)) return;
        const emoji = lookupEmoji(doc.sliceString(node.from + 1, node.to - 1));
        if (!emoji) return;
        if (isActive(node.from)) addMark(node.from, node.to, "cm-md-emoji-src");
        else addReplace(node.from, node.to, new TextWidget(emoji, "cm-md-emoji"));
        return;
      }
    }

    const style = INLINE_STYLES[name];
    if (style) {
      const [from, to] = contentSpan(node, style.marker);
      addMark(from, to, style.cls);
    }
  };

  tree.iterate({ enter: (ref) => visit(ref.node) });

  // #tag：与卡片一样，跳过代码、链接和图片里的 #
  for (let n = 1; n <= doc.lines; n++) {
    const line = doc.line(n);
    if (!line.text.includes("#")) continue;
    for (const m of line.text.matchAll(TAG_RE)) {
      const raw = m[2];
      if (!normalizeTag(raw)) continue;
      const start = line.from + (m.index ?? 0) + m[1].length;
      const length = 1 + raw.replace(TRAILING_PUNCT, "").length;
      if (length <= 1) continue;
      if (hasAncestor(tree.resolveInner(start, 1), TAG_SKIP)) continue;
      addMark(start, start + length, "cm-md-tag");
    }
  }

  for (const [from, classes] of lineClasses) {
    items.push({ from, to: from, deco: Decoration.line({ class: classes.join(" ") }) });
  }

  return { decorations: buildSet(items), atomic: buildSet(atomicItems) };
}

function buildSet(items: DecoItem[]): DecorationSet {
  // RangeSetBuilder 要求按 from + startSide 排序；line 的 startSide 最小，会排在同位置的其它装饰前
  items.sort((a, b) => a.from - b.from || a.deco.startSide - b.deco.startSide || a.to - b.to);
  const builder = new RangeSetBuilder<Decoration>();
  for (const item of items) builder.add(item.from, item.to, item.deco);
  return builder.finish();
}

/** 简单的纯文本 widget：列表圆点、Emoji 字符 */
class TextWidget extends WidgetType {
  constructor(
    readonly text: string,
    readonly cls: string,
    readonly decorative = false,
  ) {
    super();
  }

  eq(other: TextWidget) {
    return this.text === other.text && this.cls === other.cls && this.decorative === other.decorative;
  }

  /** 纯展示 widget：点击仍然交给编辑器，方便把光标放到这一行 */
  ignoreEvent() {
    return false;
  }

  toDOM() {
    const span = document.createElement("span");
    span.className = this.cls;
    span.textContent = this.text;
    if (this.decorative) span.setAttribute("aria-hidden", "true");
    return span;
  }
}

/** 任务框：点击直接改对应位置的 [ ] / [x]，保存仍交给父组件 */
class TaskWidget extends WidgetType {
  constructor(readonly checked: boolean) {
    super();
  }

  eq(other: TaskWidget) {
    return this.checked === other.checked;
  }

  toDOM(view: EditorView) {
    const input = document.createElement("input");
    input.type = "checkbox";
    input.className = "cm-md-taskbox";
    input.checked = this.checked;
    input.setAttribute("aria-label", this.checked ? "标记为未完成" : "标记为已完成");
    input.addEventListener("mousedown", (e) => {
      // 不要让 CodeMirror 顺手移动光标
      e.preventDefault();
      e.stopPropagation();
    });
    input.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const marker = nodeAt(view, input, "TaskMarker");
      if (!marker) return;
      const checked = view.state.sliceDoc(marker.from + 1, marker.to - 1).toLowerCase() === "x";
      view.dispatch({
        changes: { from: marker.from + 1, to: marker.to - 1, insert: checked ? " " : "x" },
      });
      view.focus();
    });
    return input;
  }
}

/** 正文内嵌图片：待上传的用本地 blob，点击开大图，右上角移除 */
class ImageWidget extends WidgetType {
  constructor(
    readonly url: string,
    readonly alt: string,
    readonly preview: string | undefined,
    readonly config: LivePreviewConfig,
  ) {
    super();
  }

  eq(other: ImageWidget) {
    return this.url === other.url && this.alt === other.alt && this.preview === other.preview;
  }

  get estimatedHeight() {
    return 180;
  }

  toDOM(view: EditorView) {
    const wrap = document.createElement("span");
    wrap.className = "cm-md-img-wrap" + (this.preview ? " cm-md-img-pending" : "");

    const img = document.createElement("img");
    img.className = "cm-md-img";
    img.src = this.preview ?? this.url;
    img.alt = this.alt || "图片";
    img.loading = "lazy";
    img.draggable = false;
    img.title = "查看大图";
    img.addEventListener("load", () => view.requestMeasure());
    img.addEventListener("error", () => {
      wrap.classList.add("cm-md-img-broken");
      img.dataset.broken = "1";
      view.requestMeasure();
    });
    img.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (img.dataset.broken) return;
      openLightbox(img.src, view);
    });
    wrap.append(img);

    if (this.preview) {
      const badge = document.createElement("span");
      badge.className = "cm-md-img-badge";
      badge.textContent = "待上传";
      wrap.append(badge);
    }

    const del = document.createElement("button");
    del.type = "button";
    del.className = "cm-md-img-del";
    del.title = "移除图片";
    del.setAttribute("aria-label", "移除图片");
    del.textContent = "×";
    del.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    del.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      const node = nodeAt(view, wrap, "Image");
      if (!node || !view.state.sliceDoc(node.from, node.to).includes(this.url)) return;
      deleteImageRange(view, node.from, node.to);
      this.config.onImageRemoved(this.url);
      view.focus();
    });
    wrap.append(del);

    return wrap;
  }
}

/** 从 widget 的 DOM 反查它在文档里的语法节点（装饰重建后 from/to 可能已经变化） */
function nodeAt(view: EditorView, dom: Node, name: string): SyntaxNode | null {
  if (!dom.isConnected) return null;
  let pos: number;
  try {
    pos = view.posAtDOM(dom);
  } catch {
    return null;
  }
  const tree = syntaxTree(view.state);
  let found: SyntaxNode | null = null;
  // pos 一般落在被替换区间的起点/终点，用左右各一个字符的范围遍历最稳
  tree.iterate({
    from: Math.max(0, pos - 1),
    to: Math.min(view.state.doc.length, pos + 1),
    enter: (ref) => {
      if (ref.name !== name || ref.from > pos || ref.to < pos) return;
      if (!found || ref.to - ref.from < found.to - found.from) found = ref.node;
    },
  });
  return found;
}

/** 删掉一行里唯一的图片时连换行一起删，不留空行 */
function deleteImageRange(view: EditorView, from: number, to: number) {
  const doc = view.state.doc;
  const line = doc.lineAt(from);
  const before = doc.sliceString(line.from, from);
  const after = doc.sliceString(to, line.to);
  if (!before.trim() && !after.trim()) {
    if (line.to < doc.length) view.dispatch({ changes: { from: line.from, to: line.to + 1 } });
    else if (line.from > 0) view.dispatch({ changes: { from: line.from - 1, to: line.to } });
    else view.dispatch({ changes: { from, to } });
  } else {
    view.dispatch({ changes: { from, to } });
  }
}

function openLightbox(src: string, back?: EditorView) {
  if (!src) return;
  document.querySelectorAll(".lightbox.cm-md-lightbox").forEach((el) => el.remove());

  const box = document.createElement("div");
  box.className = "lightbox cm-md-lightbox";
  box.tabIndex = -1;
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-modal", "true");
  box.setAttribute("aria-label", "图片预览");

  const img = document.createElement("img");
  img.src = src;
  img.alt = "";
  box.append(img);

  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") close();
  };
  const close = () => {
    box.remove();
    document.removeEventListener("keydown", onKey);
    if (back?.dom.isConnected) back.focus();
  };

  // 卡片编辑态是「点外部就保存」：预览层的按下不能冒泡到 document
  box.addEventListener("mousedown", (e) => e.stopPropagation());
  box.addEventListener("click", (e) => {
    e.stopPropagation();
    close();
  });
  document.addEventListener("keydown", onKey);
  document.body.append(box);
  box.focus();
}
