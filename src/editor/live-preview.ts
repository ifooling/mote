import { syntaxTree } from "@codemirror/language";
import { RangeSetBuilder, StateEffect, StateField, type EditorState, type Extension } from "@codemirror/state";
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
import { createCalloutIcon, parseCalloutLine } from "../callout";
import { EMOJI_RE, lookupEmoji } from "../emoji";
import { renderMarkdown } from "../markdown";

/**
 * Markdown 所见即所得（Obsidian live preview 式）：
 * 文档内容始终是原始 Markdown，这里只按视口与选区给视图加装饰。
 * - 行内语法（强调、代码、链接、Emoji、图片）：仅当选区与该节点相交时展开源码，避免长段落整段跳动
 * - 块级语法（标题、引用、Callout、代码块、列表、分隔线、表格）：按所在行/块展开源码
 * - 失焦且无选区时全部收起为预览态
 * 因此保存、搜索、导出、分享等链路完全不用改。
 */
export interface LivePreviewConfig {
  /** 待上传图片的本地 blob 地址（正文里存的是上传后才会存在的 /api/attachments/<id>） */
  pendingPreview: (url: string) => string | undefined;
}

interface DecoItem {
  from: number;
  to: number;
  deco: Decoration;
  isReplace?: boolean;
}

const HEADING_RE = /^ATXHeading([1-6])$/;
const SETEXT_RE = /^SetextHeading([12])$/;
const IS_APPLE =
  typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
const LINK_OPEN_HINT = IS_APPLE ? "⌘ + 点击打开：" : "Ctrl + 点击打开：";

/** 行内标记：父节点负责样式与两侧标记收起 */
const INLINE_STYLES: Record<string, { marker: string; cls: string }> = {
  StrongEmphasis: { marker: "EmphasisMark", cls: "cm-md-strong" },
  Emphasis: { marker: "EmphasisMark", cls: "cm-md-em" },
  Strikethrough: { marker: "StrikethroughMark", cls: "cm-md-strike" },
  InlineCode: { marker: "CodeMark", cls: "cm-md-code" },
};

/** 这些祖先里的 # 和 :emoji: 不作装饰（与 markdown.ts 的 linkifyTags / replaceEmojis 规则对齐） */
const TEXT_DECO_SKIP = new Set([
  "InlineCode",
  "FencedCode",
  "CodeBlock",
  "Link",
  "Image",
  "Autolink",
  "URL",
  "HTMLBlock",
  "HTMLTag",
  "Comment",
  "CommentBlock",
  "ProcessingInstruction",
]);

const LINK_URL_SKIP = new Set(["Link", "Image", "Autolink"]);

/** 同步编辑器焦点状态到 StateField，供跨行块级装饰（如表格）判断失焦收起 */
const focusEffect = StateEffect.define<boolean>();
const editorFocusedField = StateField.define<boolean>({
  create: () => false,
  update(value, tr) {
    for (const e of tr.effects) if (e.is(focusEffect)) return e.value;
    return value;
  },
});

/** 顶层独立表格才适合用 block replace 整体预览（避免与引用块 / 列表的逐行装饰冲突） */
function isStandaloneTable(state: EditorState, node: SyntaxNode): boolean {
  if (node.parent?.name !== "Document") return false;
  const doc = state.doc;
  const first = doc.lineAt(node.from);
  const last = doc.lineAt(Math.max(node.from, node.to - 1));
  if (last.number <= first.number) return false;
  return doc.sliceString(first.from, node.from).trim() === "" && doc.sliceString(node.to, last.to).trim() === "";
}

function docHasPipe(doc: EditorState["doc"]): boolean {
  const iter = doc.iter();
  while (!iter.next().done) {
    if (iter.value.includes("|")) return true;
  }
  return false;
}

function buildTableDecorations(state: EditorState, config: LivePreviewConfig): DecorationSet {
  const doc = state.doc;
  // 绝大多数短笔记不含表格：先 O(n) 扫描是否有竖线，避免每次光标移动都全树遍历语法树
  if (!docHasPipe(doc)) return Decoration.none;
  const showSource = state.field(editorFocusedField) || state.selection.ranges.some((r) => !r.empty);
  const activeLines = new Set<number>();
  if (showSource) {
    for (const range of state.selection.ranges) {
      const first = doc.lineAt(range.from).number;
      const last = doc.lineAt(range.to).number;
      for (let n = first; n <= last; n++) activeLines.add(n);
    }
  }

  const builder = new RangeSetBuilder<Decoration>();
  syntaxTree(state).iterate({
    enter(ref) {
      if (ref.name !== "Table") return;
      const node = ref.node;
      if (!isStandaloneTable(state, node)) return false;
      const first = doc.lineAt(node.from).number;
      const last = doc.lineAt(Math.max(node.from, node.to - 1)).number;
      for (let n = first; n <= last; n++) {
        if (activeLines.has(n)) return false;
      }
      const from = doc.line(first).from;
      const to = doc.line(last).to;
      const raw = doc.sliceString(from, to);
      builder.add(
        from,
        to,
        Decoration.replace({
          block: true,
          widget: new TableWidget(raw, config),
        }),
      );
      return false;
    },
  });
  return builder.finish();
}

function headingLevel(name: string): number | null {
  const m = HEADING_RE.exec(name);
  return m ? Number(m[1]) : null;
}

function setextLevel(name: string): number | null {
  const m = SETEXT_RE.exec(name);
  return m ? Number(m[1]) : null;
}

function hasAncestor(node: SyntaxNode | null, names: Set<string>): boolean {
  for (let n = node; n; n = n.parent) if (names.has(n.name)) return true;
  return false;
}

function outermostBlockquote(node: SyntaxNode | null): SyntaxNode | null {
  let outer: SyntaxNode | null = null;
  for (let n = node; n; n = n.parent) {
    if (n.name === "Blockquote") outer = n;
  }
  return outer;
}

function unwrapAngleUrl(raw: string): string {
  const s = raw.trim();
  return s.startsWith("<") && s.endsWith(">") ? s.slice(1, -1).trim() : s;
}

/** 校验可安全打开的链接地址（禁止危险协议） */
function safeHref(raw: string): string | null {
  const cleaned = unwrapAngleUrl(raw);
  if (!cleaned) return null;
  if (/^(?:javascript|vbscript|file|data):/i.test(cleaned)) return null;
  if (/^www\./i.test(cleaned)) return `https://${cleaned}`;
  if (/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleaned)) return `mailto:${cleaned}`;
  return cleaned;
}

/** 校验可安全预览的图片地址 */
function safeImageUrl(raw: string): string | null {
  const cleaned = unwrapAngleUrl(raw);
  if (!cleaned) return null;
  if (/^(?:javascript|vbscript|file):/i.test(cleaned)) return null;
  if (/^data:(?!image\/)/i.test(cleaned)) return null;
  return cleaned;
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

interface InlineLinkParts {
  openBracket: SyntaxNode;
  closeBracket: SyntaxNode;
  openParen: SyntaxNode;
  closeParen: SyntaxNode;
  urlNode: SyntaxNode;
}

/**
 * 精确拆解行内链接 `[文字](url "title")` 或行内图片 `![alt](url "title")`。
 * 通过 4 个直接子 LinkMark 的位置区分目标 URL 与链接文字内可能出现的 GFM Autolink URL，
 * 避免把 `[https://a.com](https://b.com)` 的展示文字藏掉，也支持含平衡括号的 URL。
 */
function parseInlineLinkParts(node: SyntaxNode): InlineLinkParts | null {
  const marks: SyntaxNode[] = [];
  for (let ch = node.firstChild; ch; ch = ch.nextSibling) {
    if (ch.name === "LinkMark") marks.push(ch);
  }
  if (marks.length < 4) return null;
  const openBracket = marks[0];
  const closeParen = marks[marks.length - 1];
  const openParen = marks[marks.length - 2];
  const closeBracket = marks[marks.length - 3];
  if (
    openBracket.from !== node.from ||
    closeParen.to !== node.to ||
    openParen.from !== closeBracket.to
  ) {
    return null;
  }
  let urlNode: SyntaxNode | null = null;
  for (let ch = openParen.nextSibling; ch && ch.from < closeParen.from; ch = ch.nextSibling) {
    if (ch.name === "URL") {
      urlNode = ch;
      break;
    }
  }
  if (!urlNode) return null;
  return { openBracket, closeBracket, openParen, closeParen, urlNode };
}

export function livePreview(config: LivePreviewConfig): Extension {
  const tableField = StateField.define<DecorationSet>({
    create(state) {
      return buildTableDecorations(state, config);
    },
    update(deco, tr) {
      if (
        tr.docChanged ||
        tr.selection ||
        tr.effects.some((e) => e.is(focusEffect)) ||
        syntaxTree(tr.startState) !== syntaxTree(tr.state)
      ) {
        return buildTableDecorations(tr.state, config);
      }
      return deco;
    },
    provide: (f) => EditorView.decorations.from(f),
  });

  const plugin = ViewPlugin.fromClass(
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
        if (
          u.docChanged ||
          u.selectionSet ||
          u.viewportChanged ||
          u.focusChanged ||
          syntaxTree(u.startState) !== syntaxTree(u.state)
        ) {
          this.rebuild(u.view);
        }
      }
    },
    {
      decorations: (p) => p.decorations,
      // 隐藏的标记是原子区间：光标不会停在不可见的 ** / # 里
      provide: (p) => EditorView.atomicRanges.of((view) => view.plugin(p)?.atomic ?? Decoration.none),
    },
  );

  // 同步焦点到 StateField，并支持按住 Cmd / Ctrl 点击链接直接在新标签页打开
  const domHandlers = EditorView.domEventHandlers({
    focus(_e, view) {
      if (!view.state.field(editorFocusedField)) {
        view.dispatch({ effects: focusEffect.of(true) });
      }
      return false;
    },
    blur(_e, view) {
      if (view.state.field(editorFocusedField)) {
        view.dispatch({ effects: focusEffect.of(false) });
      }
      return false;
    },
    click(e) {
      if (!(e.metaKey || e.ctrlKey)) return false;
      const target = e.target instanceof Element ? e.target.closest<HTMLElement>("[data-href]") : null;
      const href = target?.dataset.href;
      if (!href) return false;
      const safe = safeHref(href);
      if (!safe) return false;
      e.preventDefault();
      e.stopPropagation();
      window.open(safe, "_blank", "noopener,noreferrer");
      return true;
    },
  });

  return [editorFocusedField, tableField, plugin, domHandlers];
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

  // 失焦且没有非空选区时全部收起为预览；聚焦或有选区时按选区展开源码
  const showSource = view.hasFocus || state.selection.ranges.some((r) => !r.empty);
  const activeRanges = showSource ? state.selection.ranges : [];
  const activeLines = new Set<number>();
  for (const range of activeRanges) {
    const first = doc.lineAt(range.from).number;
    const last = doc.lineAt(range.to).number;
    for (let n = first; n <= last; n++) activeLines.add(n);
  }

  const isLineActive = (pos: number) => activeLines.has(doc.lineAt(pos).number);
  const isBlockActive = (node: SyntaxNode) => {
    const first = doc.lineAt(node.from).number;
    const last = doc.lineAt(Math.max(node.from, node.to - 1)).number;
    for (let n = first; n <= last; n++) if (activeLines.has(n)) return true;
    return false;
  };
  /** 行内节点：选区与节点区间重叠（含两端接触）即展开源码 */
  const isRangeActive = (from: number, to: number) =>
    activeRanges.some((r) => r.from <= to && r.to >= from);

  const isSingleLine = (from: number, to: number) =>
    to > from && doc.lineAt(from).number === doc.lineAt(to - 1).number;

  // 只处理视口可见范围，避免长笔记每次移动光标全量遍历整篇文档
  const visibleRanges = view.visibleRanges.length ? view.visibleRanges : [{ from: 0, to: doc.length }];
  const visibleLineIntervals: [number, number][] = [];
  let minVisLine = doc.lines;
  let maxVisLine = 1;
  for (const vr of visibleRanges) {
    const a = doc.lineAt(vr.from).number;
    const b = doc.lineAt(vr.to).number;
    visibleLineIntervals.push([a, b]);
    if (a < minVisLine) minVisLine = a;
    if (b > maxVisLine) maxVisLine = b;
  }
  const isLineVisible = (lineNo: number) =>
    visibleLineIntervals.some(([a, b]) => lineNo >= a && lineNo <= b);

  const addLine = (pos: number, ...classes: string[]) => {
    const from = doc.lineAt(pos).from;
    const list = lineClasses.get(from) ?? [];
    for (const cls of classes) if (cls && !list.includes(cls)) list.push(cls);
    lineClasses.set(from, list);
  };

  const addMark = (from: number, to: number, cls: string, attributes?: Record<string, string>) => {
    if (from >= to) return;
    items.push({ from, to, deco: Decoration.mark(attributes ? { class: cls, attributes } : { class: cls }) });
  };

  const addReplace = (from: number, to: number, widget?: WidgetType) => {
    // ViewPlugin 不允许跨行 Decoration.replace，这里统一兜底拦截防止运行时抛错
    if (from >= to || !isSingleLine(from, to)) return;
    const deco = Decoration.replace(widget ? { widget } : {});
    items.push({ from, to, deco, isReplace: true });
    atomicItems.push({ from, to, deco, isReplace: true });
  };

  /** 收起一个标记；maxSpaces > 0 时顺带吃掉后面至多 maxSpaces 个空白字符 */
  const hideNode = (node: SyntaxNode, maxSpaces = 0) => {
    let to = node.to;
    let eaten = 0;
    const lineEnd = doc.lineAt(node.to).to;
    while (eaten < maxSpaces && to < lineEnd) {
      const ch = doc.sliceString(to, to + 1);
      if (ch !== " " && ch !== "\t") break;
      to++;
      eaten++;
    }
    addReplace(node.from, to);
  };

  const seenNodes = new Set<string>();

  /** 返回 false 时不再遍历子树（图片整段已经处理，内部 alt 标记不需要再装饰） */
  const visit = (node: SyntaxNode): boolean | void => {
    const key = `${node.name}:${node.from}:${node.to}`;
    const alreadySeen = seenNodes.has(key);
    if (alreadySeen) {
      if (node.name === "Image") return false;
      if (node.name === "Table" && isStandaloneTable(state, node) && !isBlockActive(node)) return false;
      return undefined;
    }
    seenNodes.add(key);

    const name = node.name;
    const level = headingLevel(name);
    if (level) {
      addLine(node.from, `cm-md-h${level}`);
      return;
    }
    const sLevel = setextLevel(name);
    if (sLevel) {
      const first = doc.lineAt(node.from).number;
      const last = doc.lineAt(Math.max(node.from, node.to - 1)).number;
      // Setext 标题文字在除最后一行（=== / ---）之外的行
      for (let n = Math.max(first, minVisLine); n <= Math.min(last - 1, maxVisLine); n++) {
        if (isLineVisible(n)) addLine(doc.line(n).from, `cm-md-h${sLevel}`);
      }
      return;
    }

    switch (name) {
      case "HeaderMark": {
        const parent = node.parent;
        if (parent && headingLevel(parent.name) && !isLineActive(node.from)) {
          const line = doc.lineAt(node.from);
          const before = doc.sliceString(line.from, node.from);
          if (!before.trim()) {
            // 行首 # 标记：吃掉后续空白
            hideNode(node, Infinity);
          } else {
            // 行尾闭合 ### 标记：连同前面的空格一起收起
            let from = node.from;
            while (from > line.from && /[ \t]/.test(doc.sliceString(from - 1, from))) from--;
            addReplace(from, node.to);
          }
        }
        return;
      }

      case "Blockquote": {
        const first = doc.lineAt(node.from).number;
        const last = doc.lineAt(Math.max(node.from, node.to - 1)).number;
        const isOuter = outermostBlockquote(node) === node;
        if (!isOuter) {
          // 嵌套引用块只做轻量缩进标记，绝不重复加首尾圆角以免打断外层引用框
          for (let n = Math.max(first, minVisLine); n <= Math.min(last, maxVisLine); n++) {
            if (isLineVisible(n)) addLine(doc.line(n).from, "cm-md-quote-nested");
          }
          return;
        }

        const firstLine = doc.line(first);
        const callout = parseCalloutLine(firstLine.text);
        const active = isBlockActive(node);
        for (let n = Math.max(first, minVisLine); n <= Math.min(last, maxVisLine); n++) {
          if (!isLineVisible(n)) continue;
          const classes = ["cm-md-quote"];
          if (n === first) classes.push("cm-md-quote-first");
          if (n === last) classes.push("cm-md-quote-last");
          if (callout) classes.push("cm-md-callout", `cm-md-callout-${callout.type}`);
          addLine(doc.line(n).from, ...classes);
        }

        if (callout && isLineVisible(first)) {
          const mFrom = firstLine.from + callout.markStart;
          const mTo = firstLine.from + callout.markEnd;
          const pTo = firstLine.from + callout.prefixEnd;
          if (active) {
            addMark(mFrom, mTo, "cm-md-callout-mark");
          } else {
            addReplace(
              mFrom,
              pTo,
              new CalloutBadgeWidget(callout.type, callout.info.svg, callout.hasTitle ? "" : callout.info.label),
            );
            if (callout.hasTitle) addMark(pTo, firstLine.to, "cm-md-callout-title");
          }
        }
        return;
      }

      case "QuoteMark": {
        // 引用块以最外层为整体：任意一行在选区里，整块露出 >
        const outer = outermostBlockquote(node);
        if (!outer || !isBlockActive(outer)) {
          // CommonMark 规范：> 后至多消耗 1 个可选空格，不误吞缩进
          hideNode(node, 1);
        }
        return;
      }

      case "FencedCode": {
        const first = doc.lineAt(node.from).number;
        const last = doc.lineAt(Math.max(node.from, node.to - 1)).number;
        const active = isBlockActive(node);
        const infoNode = node.getChild("CodeInfo");
        const lang = infoNode ? doc.sliceString(infoNode.from, infoNode.to).trim() : "";
        const lastChild = node.lastChild;
        const hasClosingFence =
          last > first &&
          Boolean(lastChild && lastChild.name === "CodeMark" && doc.lineAt(lastChild.from).number === last);

        for (let n = Math.max(first, minVisLine); n <= Math.min(last, maxVisLine); n++) {
          if (!isLineVisible(n)) continue;
          const line = doc.line(n);
          const classes = ["cm-md-codeblock"];
          if (n === first) classes.push("cm-md-codeblock-first");
          if (n === last) classes.push("cm-md-codeblock-last");
          if (n === first) {
            classes.push("cm-md-codeblock-fence");
            if (!active && last > first) {
              classes.push("cm-md-codeblock-fence-folded");
              const fenceFrom = Math.max(line.from, node.from);
              if (fenceFrom < line.to) addReplace(fenceFrom, line.to, new CodeLangWidget(lang));
            }
          } else if (n === last && hasClosingFence && lastChild) {
            classes.push("cm-md-codeblock-fence");
            if (!active) {
              classes.push("cm-md-codeblock-fence-folded");
              const fenceFrom = Math.max(line.from, lastChild.from);
              if (fenceFrom < line.to) addReplace(fenceFrom, line.to);
            }
          }
          addLine(line.from, ...classes);
        }
        return;
      }

      case "HorizontalRule": {
        if (!isLineActive(node.from) && isSingleLine(node.from, node.to)) {
          addLine(node.from, "cm-md-hr-line");
          addReplace(node.from, node.to, new HrWidget());
        } else {
          addMark(node.from, node.to, "cm-md-hr-src");
        }
        return;
      }

      case "Table": {
        // 非活动态的独立表格已由 StateField 替换为 HTML 表格预览，这里直接跳过子树
        if (isStandaloneTable(state, node) && !isBlockActive(node)) return false;

        const first = doc.lineAt(node.from).number;
        const last = doc.lineAt(Math.max(node.from, node.to - 1)).number;
        const header = node.getChild("TableHeader");
        const headerLine = header ? doc.lineAt(header.from).number : -1;
        const delim = node.getChild("TableDelimiter");
        const delimLine = delim ? doc.lineAt(delim.from).number : -1;

        for (let n = Math.max(first, minVisLine); n <= Math.min(last, maxVisLine); n++) {
          if (!isLineVisible(n)) continue;
          const classes = ["cm-md-table"];
          if (n === first) classes.push("cm-md-table-first");
          if (n === last) classes.push("cm-md-table-last");
          if (n === headerLine) classes.push("cm-md-table-head");
          if (n === delimLine) classes.push("cm-md-table-delim");
          addLine(doc.line(n).from, ...classes);
        }
        return;
      }

      case "TableDelimiter": {
        addMark(node.from, node.to, "cm-md-table-pipe");
        return;
      }

      case "ListMark": {
        const taskItem = Boolean(node.parent?.getChild("Task"));
        const text = doc.sliceString(node.from, node.to);
        if (taskItem) {
          if (isLineActive(node.from)) addMark(node.from, node.to, "cm-md-listmark");
          else hideNode(node, Infinity);
        } else if (/^[-*+]$/.test(text)) {
          if (isLineActive(node.from)) addMark(node.from, node.to, "cm-md-listmark");
          else addReplace(node.from, node.to, new TextWidget("•", "cm-md-bullet", true));
        } else {
          addMark(node.from, node.to, "cm-md-listnum");
        }
        return;
      }

      case "TaskMarker": {
        const checked = doc.sliceString(node.from + 1, node.to - 1).toLowerCase() === "x";
        const line = doc.lineAt(node.from);
        const afterCh = node.to < line.to ? doc.sliceString(node.to, node.to + 1) : "";
        const replaceTo = afterCh === " " || afterCh === "\t" ? node.to + 1 : node.to;
        if (!isLineActive(node.from)) addReplace(node.from, replaceTo, new TaskWidget(checked));
        if (checked) {
          // 跳过复选框后的前导空格，且覆盖同一 Task 的续行（不伤及嵌套子列表）
          let textStart = node.to;
          while (textStart < line.to && /[ \t]/.test(doc.sliceString(textStart, textStart + 1))) textStart++;
          const taskEnd = node.parent?.name === "Task" ? node.parent.to : line.to;
          addMark(textStart, taskEnd, "cm-md-task-done");
        }
        return;
      }

      case "Link": {
        const parts = parseInlineLinkParts(node);
        if (!parts) return;
        const rawUrl = doc.sliceString(parts.urlNode.from, parts.urlNode.to);
        const href = safeHref(rawUrl);
        addMark(
          parts.openBracket.to,
          parts.closeBracket.from,
          "cm-md-link",
          href ? { "data-href": href, title: `${LINK_OPEN_HINT}${href}` } : undefined,
        );
        if (
          !isRangeActive(node.from, node.to) &&
          isSingleLine(parts.closeBracket.from, parts.closeParen.to)
        ) {
          addReplace(parts.openBracket.from, parts.openBracket.to);
          addReplace(parts.closeBracket.from, parts.closeParen.to);
        }
        return;
      }

      case "Autolink": {
        const urlNode = node.getChild("URL");
        if (!urlNode) return;
        const href = safeHref(doc.sliceString(urlNode.from, urlNode.to));
        addMark(
          urlNode.from,
          urlNode.to,
          "cm-md-link",
          href ? { "data-href": href, title: `${LINK_OPEN_HINT}${href}` } : undefined,
        );
        if (!isRangeActive(node.from, node.to)) {
          for (let ch = node.firstChild; ch; ch = ch.nextSibling) {
            if (ch.name === "LinkMark") addReplace(ch.from, ch.to);
          }
        }
        return;
      }

      case "URL": {
        // 仅装饰独立出现的 GFM 裸链接（Link / Image / Autolink 内的 URL 已由父节点处理）
        if (hasAncestor(node.parent, LINK_URL_SKIP)) return;
        const href = safeHref(doc.sliceString(node.from, node.to));
        addMark(
          node.from,
          node.to,
          "cm-md-link",
          href ? { "data-href": href, title: `${LINK_OPEN_HINT}${href}` } : undefined,
        );
        return;
      }

      case "Image": {
        const parts = parseInlineLinkParts(node);
        if (!parts) return false;
        const url = safeImageUrl(doc.sliceString(parts.urlNode.from, parts.urlNode.to));
        if (!url) return false;
        if (!isSingleLine(node.from, node.to) || isRangeActive(node.from, node.to)) {
          addMark(node.from, node.to, "cm-md-image-src");
          return false;
        }
        const alt = doc.sliceString(parts.openBracket.to, parts.closeBracket.from);
        addReplace(node.from, node.to, new ImageWidget(url, alt, config.pendingPreview(url)));
        return false;
      }
    }

    const style = INLINE_STYLES[name];
    if (style) {
      const [from, to] = contentSpan(node, style.marker);
      addMark(from, to, style.cls);
      if (!isRangeActive(node.from, node.to)) {
        for (let ch = node.firstChild; ch; ch = ch.nextSibling) {
          if (ch.name === style.marker) addReplace(ch.from, ch.to);
        }
      }
    }
  };

  for (const vr of visibleRanges) {
    tree.iterate({ from: vr.from, to: vr.to, enter: (ref) => visit(ref.node) });
  }

  // 仅在可见行扫描 #tag 与 :emoji:（EMOJI_RE 支持 :+1:、:e-mail: 等带 +/- 的标准短代码）
  const scannedLines = new Set<number>();
  for (const [a, b] of visibleLineIntervals) {
    for (let n = a; n <= b; n++) {
      if (scannedLines.has(n)) continue;
      scannedLines.add(n);
      const line = doc.line(n);

      if (line.text.includes("#")) {
        for (const m of line.text.matchAll(TAG_RE)) {
          const raw = m[2];
          if (!normalizeTag(raw)) continue;
          const start = line.from + (m.index ?? 0) + m[1].length;
          const length = 1 + raw.replace(TRAILING_PUNCT, "").length;
          if (length <= 1) continue;
          if (hasAncestor(tree.resolveInner(start, 1), TEXT_DECO_SKIP)) continue;
          addMark(start, start + length, "cm-md-tag");
        }
      }

      if (line.text.includes(":")) {
        for (const m of line.text.matchAll(EMOJI_RE)) {
          const emoji = lookupEmoji(m[1]);
          if (!emoji) continue;
          const start = line.from + (m.index ?? 0);
          const end = start + m[0].length;
          if (hasAncestor(tree.resolveInner(start, 1), TEXT_DECO_SKIP)) continue;
          if (isRangeActive(start, end)) addMark(start, end, "cm-md-emoji-src");
          else addReplace(start, end, new TextWidget(emoji, "cm-md-emoji"));
        }
      }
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
  let lastReplaceTo = -1;
  for (const item of items) {
    if (item.isReplace) {
      // 防御极端嵌套语法产生的重叠 replace，避免视图崩溃
      if (item.from < lastReplaceTo) continue;
      lastReplaceTo = item.to;
    }
    builder.add(item.from, item.to, item.deco);
  }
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

/** Callout 标题栏前缀图标（无自定义标题时附带中文类型名） */
class CalloutBadgeWidget extends WidgetType {
  constructor(
    readonly type: string,
    readonly svg: string,
    readonly fallbackLabel: string,
  ) {
    super();
  }

  eq(other: CalloutBadgeWidget) {
    return this.type === other.type && this.fallbackLabel === other.fallbackLabel;
  }

  ignoreEvent() {
    return false;
  }

  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-md-callout-badge";
    span.append(createCalloutIcon(this.svg));
    if (this.fallbackLabel) {
      const label = document.createElement("span");
      label.className = "cm-md-callout-title";
      label.textContent = this.fallbackLabel;
      span.append(label);
    }
    return span;
  }
}

/** 围栏代码块收起后的语言角标 */
class CodeLangWidget extends WidgetType {
  constructor(readonly lang: string) {
    super();
  }

  eq(other: CodeLangWidget) {
    return this.lang === other.lang;
  }

  ignoreEvent() {
    return false;
  }

  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-md-codeblock-lang";
    span.textContent = this.lang;
    return span;
  }
}

/** 水平分隔线（--- / *** / ___） */
class HrWidget extends WidgetType {
  eq() {
    return true;
  }

  ignoreEvent() {
    return false;
  }

  toDOM() {
    const span = document.createElement("span");
    span.className = "cm-md-hr";
    span.setAttribute("aria-hidden", "true");
    return span;
  }
}

/** 定位 Markdown 表格某一行第 colIdx 个单元格的文本起始偏移，方便点击单元格精准落光标 */
function cellOffsetInLine(lineText: string, colIdx: number): number {
  let i = 0;
  while (i < lineText.length && (lineText[i] === " " || lineText[i] === "\t")) i++;
  if (lineText[i] === "|") i++;

  let col = 0;
  let cellStart = i;
  let esc = false;
  for (; i < lineText.length; i++) {
    const ch = lineText[i];
    if (esc) {
      esc = false;
      continue;
    }
    if (ch === "\\") {
      esc = true;
      continue;
    }
    if (ch === "|") {
      if (col === colIdx) break;
      col++;
      cellStart = i + 1;
    }
  }
  while (cellStart < lineText.length && (lineText[cellStart] === " " || lineText[cellStart] === "\t")) {
    cellStart++;
  }
  return Math.min(cellStart, lineText.length);
}

/**
 * 块级 GFM 表格所见即所得预览：
 * 复用 renderMarkdown 渲染真正的 HTML 表格（对齐方式、行内格式、Emoji、标签与卡片阅读态一致）；
 * 点击任意单元格即展开源码并将光标精准定位到对应行与列，按住 Cmd/Ctrl 点击链接则直接打开。
 */
class TableWidget extends WidgetType {
  constructor(
    readonly raw: string,
    readonly config: LivePreviewConfig,
  ) {
    super();
  }

  eq(other: TableWidget) {
    return this.raw === other.raw;
  }

  get estimatedHeight() {
    const rows = this.raw.split("\n").length;
    return Math.max(88, (rows - 1) * 38 + 20);
  }

  toDOM(view: EditorView) {
    const host = document.createElement("div");
    host.className = "cm-md-table-widget markdown";
    host.innerHTML = renderMarkdown(this.raw);

    // 表格单元格内若有待上传图片，同样替换为本地 blob 预览
    host.querySelectorAll<HTMLImageElement>("img").forEach((img) => {
      const orig = img.getAttribute("src") ?? "";
      const blob = this.config.pendingPreview(orig);
      if (blob) img.src = blob;
    });
    // 提示外部链接按住 Cmd/Ctrl 打开
    host.querySelectorAll<HTMLAnchorElement>("a[href]:not(.tag)").forEach((a) => {
      const href = a.getAttribute("href") ?? "";
      if (href) a.title = `${LINK_OPEN_HINT}${href}`;
    });

    host.addEventListener("mousedown", (e) => {
      const link = e.target instanceof Element ? e.target.closest<HTMLAnchorElement>("a[href]:not(.tag)") : null;
      if (link && (e.metaKey || e.ctrlKey)) return;
      e.preventDefault();
      e.stopPropagation();
    });

    host.addEventListener("click", (e) => {
      const target = e.target instanceof Element ? e.target : null;
      const link = target?.closest<HTMLAnchorElement>("a[href]:not(.tag)");
      if (link && (e.metaKey || e.ctrlKey)) {
        const safe = safeHref(link.getAttribute("href") ?? "");
        if (safe) {
          e.preventDefault();
          e.stopPropagation();
          window.open(safe, "_blank", "noopener,noreferrer");
          return;
        }
      }
      // 普通点击（含点击标签或普通链接）：切入源码编辑并定位到所点单元格
      e.preventDefault();
      e.stopPropagation();

      let basePos: number;
      try {
        basePos = view.posAtDOM(host);
      } catch {
        return;
      }
      const doc = view.state.doc;
      const firstLineNo = doc.lineAt(basePos).number;
      let targetLineNo = firstLineNo;
      let colIdx = 0;

      const cell = target?.closest<HTMLTableCellElement>("th, td");
      const tr = cell?.closest("tr");
      if (cell && tr) {
        colIdx = cell.cellIndex >= 0 ? cell.cellIndex : 0;
        const tbody = tr.closest("tbody");
        if (tbody) {
          const rowIdx = Array.from(tbody.rows).indexOf(tr);
          if (rowIdx >= 0) targetLineNo = Math.min(doc.lines, firstLineNo + 2 + rowIdx);
        }
      }
      const line = doc.line(targetLineNo);
      const anchor = line.from + cellOffsetInLine(line.text, colIdx);
      view.dispatch({ selection: { anchor }, scrollIntoView: true });
      view.focus();
    });

    return host;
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
    });
    return input;
  }
}

/** 正文内嵌图片：待上传的用本地 blob，点击开大图，支持切源码编辑与移除（可 Ctrl+Z 撤销） */
class ImageWidget extends WidgetType {
  constructor(
    readonly url: string,
    readonly alt: string,
    readonly preview: string | undefined,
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

    const locateSelf = () =>
      nodeAt(view, wrap, "Image", (n) => view.state.sliceDoc(n.from, n.to).includes(this.url));

    const focusSource = () => {
      const node = locateSelf();
      if (!node) return;
      view.dispatch({ selection: { anchor: node.from }, scrollIntoView: true });
      view.focus();
    };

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
      wrap.title = "图片加载失败，点击编辑链接";
      view.requestMeasure();
    });
    img.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (img.dataset.broken) {
        focusSource();
        return;
      }
      openLightbox(img.src, view);
    });
    wrap.append(img);

    // 加载失败时，点击占位框可直接进入源码编辑修改 URL
    wrap.addEventListener("click", (e) => {
      if (!img.dataset.broken) return;
      e.preventDefault();
      e.stopPropagation();
      focusSource();
    });

    if (this.preview) {
      const badge = document.createElement("span");
      badge.className = "cm-md-img-badge";
      badge.textContent = "待上传";
      wrap.append(badge);
    }

    const actions = document.createElement("span");
    actions.className = "cm-md-img-actions";

    const editBtn = document.createElement("button");
    editBtn.type = "button";
    editBtn.className = "cm-md-img-act";
    editBtn.title = "编辑图片源码";
    editBtn.setAttribute("aria-label", "编辑图片源码");
    editBtn.textContent = "</>";
    editBtn.addEventListener("mousedown", (e) => {
      e.preventDefault();
      e.stopPropagation();
    });
    editBtn.addEventListener("click", (e) => {
      e.preventDefault();
      e.stopPropagation();
      focusSource();
    });

    const del = document.createElement("button");
    del.type = "button";
    del.className = "cm-md-img-act cm-md-img-del";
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
      const node = locateSelf();
      if (!node) return;
      deleteImageRange(view, node.from, node.to);
      view.focus();
    });

    actions.append(editBtn, del);
    wrap.append(actions);

    return wrap;
  }
}

/**
 * 从 widget 的 DOM 反查它在文档里的语法节点：
 * 对 replace widget，posAtDOM 返回的是被替换区间的起点 from，
 * 优先精确匹配 ref.from === pos，避免紧邻两个同类节点（如 `![a](u1)![b](u2)`）错位命中前一个。
 */
function nodeAt(
  view: EditorView,
  dom: Node,
  name: string,
  match?: (node: SyntaxNode) => boolean,
): SyntaxNode | null {
  if (!dom.isConnected) return null;
  let pos: number;
  try {
    pos = view.posAtDOM(dom);
  } catch {
    return null;
  }
  const tree = syntaxTree(view.state);
  let exact: SyntaxNode | null = null;
  let fallback: SyntaxNode | null = null;
  tree.iterate({
    from: Math.max(0, pos - 1),
    to: Math.min(view.state.doc.length, pos + 1),
    enter: (ref) => {
      if (ref.name !== name || ref.from > pos || ref.to < pos) return;
      const node = ref.node;
      if (match && !match(node)) return;
      if (ref.from === pos) {
        if (!exact || ref.to - ref.from < exact.to - exact.from) exact = node;
      } else if (!fallback || ref.to - ref.from < fallback.to - fallback.from) {
        fallback = node;
      }
    },
  });
  return exact ?? fallback;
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

let closeActiveLightbox: (() => void) | null = null;

function openLightbox(src: string, back?: EditorView) {
  if (!src) return;
  closeActiveLightbox?.();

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

  const close = () => {
    if (closeActiveLightbox === close) closeActiveLightbox = null;
    box.remove();
    document.removeEventListener("keydown", onKey, true);
    if (back?.dom.isConnected) back.focus();
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  };
  closeActiveLightbox = close;

  // 卡片编辑态是「点外部就保存」：预览层的按下不能冒泡到 document
  box.addEventListener("mousedown", (e) => e.stopPropagation());
  box.addEventListener("click", (e) => {
    e.stopPropagation();
    close();
  });
  document.addEventListener("keydown", onKey, true);
  document.body.append(box);
  box.focus();
}
