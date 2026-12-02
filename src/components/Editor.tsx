import { useEffect, useRef, useState } from "react";
import { autocompletion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { drawSelection, EditorView, keymap, placeholder as placeholderExt } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { searchEmojis } from "../emoji";
import { IconBold, IconCode, IconList, IconListOrdered, IconTag } from "./Icons";

interface Props {
  initial?: string;
  placeholder?: string;
  submitLabel?: string;
  autoFocus?: boolean;
  onSubmit: (content: string) => Promise<void>;
  /** 带附件的 memo 允许清空正文 */
  allowEmpty?: boolean;
  onCancel?: () => void;
  /** 点击编辑器外部时：内容没改就取消，改过就保存（用于卡片内编辑，避免双击误触后一直停在编辑态） */
  closeOnOutsideClick?: boolean;
  /** 现有标签，用于 # 之后的自动补全 */
  tagOptions?: string[];
}

/** 编辑器里的轻量语法着色，颜色全部走主题变量，深色模式不需要再维护一套 */
const editorHighlight = HighlightStyle.define([
  { tag: tags.strong, fontWeight: "600" },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  { tag: [tags.heading1, tags.heading2, tags.heading3, tags.heading4, tags.heading5, tags.heading6], fontWeight: "600", color: "var(--text)" },
  { tag: [tags.link, tags.url], color: "var(--accent)" },
  { tag: tags.monospace, color: "var(--text-2)" },
  { tag: [tags.quote, tags.comment, tags.meta], color: "var(--muted)" },
]);

type FormatKind = "bold" | "italic" | "list" | "ordered" | "code" | "tag";

/** 在选区两侧包裹标记，或在行首插入前缀（和之前的 textarea 行为一致） */
function applyFormat(view: EditorView, kind: FormatKind) {
  const { state } = view;
  const sel = state.selection.main;
  if (kind === "bold" || kind === "italic" || kind === "code") {
    const mark = kind === "bold" ? "**" : kind === "code" ? "`" : "*";
    const text = state.sliceDoc(sel.from, sel.to);
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert: mark + text + mark },
      selection: { anchor: text ? sel.to + mark.length * 2 : sel.from + mark.length },
    });
  } else if (kind === "tag") {
    const prev = sel.from > 0 ? state.sliceDoc(sel.from - 1, sel.from) : "";
    const ins = (prev && !/\s/.test(prev) ? " " : "") + "#";
    view.dispatch({ changes: { from: sel.from, insert: ins }, selection: { anchor: sel.from + ins.length } });
  } else {
    const line = state.doc.lineAt(sel.from);
    const prefix = kind === "list" ? "- " : "1. ";
    view.dispatch({ changes: { from: line.from, insert: prefix }, selection: { anchor: sel.to + prefix.length } });
  }
  view.focus();
}

/** `#` 后面按现有标签补全；数据由调用方传进来，避免这里再发一次请求 */
function tagSource(getTags: () => string[]) {
  return (ctx: CompletionContext): CompletionResult | null => {
    const word = ctx.matchBefore(/#[^\s#]*$/);
    if (!word) return null;
    const query = word.text.slice(1).toLowerCase();
    const options = getTags()
      .filter((t) => t.toLowerCase().includes(query))
      .slice(0, 20)
      .map((t) => ({ label: `#${t}`, apply: `#${t}` }));
    return options.length ? { from: word.from, options, validFor: /^#[^\s#]*$/ } : null;
  };
}

/** `:` 后面按标准 Emoji 短代码补全；至少输入 1 个字符且前面非字母/数字，避免正常写冒号或时间 12:30 时误弹 */
function emojiSource(ctx: CompletionContext): CompletionResult | null {
  const match = ctx.matchBefore(/(?:^|[^a-zA-Z0-9_/]):([a-z0-9_+-]+)$/i);
  if (!match) return null;
  const colonIdx = match.text.lastIndexOf(":");
  const query = match.text.slice(colonIdx + 1);
  const items = searchEmojis(query);
  if (!items.length) return null;
  return {
    from: match.from + colonIdx,
    filter: false,
    options: items.map((it) => ({
      label: `:${it.name}:`,
      displayLabel: `${it.emoji} :${it.name}:`,
      apply: `:${it.name}:`,
    })),
  };
}

const IS_APPLE = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
const MOD_SUBMIT_HINT = IS_APPLE ? "⌘ + Enter" : "Ctrl + Enter";

export function Editor({
  initial = "",
  placeholder = "现在的想法是…",
  submitLabel = "发送",
  autoFocus,
  allowEmpty,
  onSubmit,
  onCancel,
  closeOnOutsideClick,
  tagOptions,
}: Props) {
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);

  // keymap 里的回调只创建一次，所以用 ref 拿最新的 props / state
  const liveRef = useRef({ value, busy, allowEmpty: Boolean(allowEmpty) });
  liveRef.current = { value, busy, allowEmpty: Boolean(allowEmpty) };
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  const tagOptionsRef = useRef(tagOptions ?? []);
  tagOptionsRef.current = tagOptions ?? [];
  const submitRef = useRef<() => void>(() => {});

  async function submit() {
    const cur = liveRef.current;
    // 以编辑器里的真实文本为准，避免 setValue 还没重渲染时拿到旧值
    const content = viewRef.current?.state.doc.toString() ?? cur.value;
    if ((!content.trim() && !cur.allowEmpty) || cur.busy) return;
    setBusy(true);
    liveRef.current.busy = true; // 立即挡住重复提交（setBusy 要等下一次渲染）
    try {
      await onSubmit(content);
      // 新建模式（无取消按钮）提交后重置为初始内容；编辑模式由父组件关闭
      if (!onCancel) {
        setValue(initial);
        const view = viewRef.current;
        if (view) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: initial } });
      }
    } finally {
      liveRef.current.busy = false;
      setBusy(false);
    }
  }
  submitRef.current = submit;

  useEffect(() => {
    const parent = hostRef.current;
    if (!parent) return;
    const view = new EditorView({
      state: EditorState.create({
        doc: initial,
        extensions: [
          history(),
          drawSelection(),
          EditorView.lineWrapping,
          // 粘贴链接保持原样，不自动改写成 [url](url)，存储内容要跟用户输入一致
          markdown({ base: markdownLanguage, pasteURLAsLink: false }),
          syntaxHighlighting(editorHighlight),
          placeholderExt(placeholder),
          autocompletion({ override: [tagSource(() => tagOptionsRef.current), emojiSource] }),
          EditorView.contentAttributes.of({
            "aria-label": placeholder,
            "aria-multiline": "true",
            role: "textbox",
            spellcheck: "false",
            autocapitalize: "off",
          }),
          keymap.of([
            {
              key: "Mod-Enter",
              run: () => {
                submitRef.current();
                return true;
              },
            },
            {
              key: "Escape",
              run: () => {
                if (!cancelRef.current) return false;
                cancelRef.current();
                return true;
              },
            },
            { key: "Mod-b", run: (v) => { applyFormat(v, "bold"); return true; } },
            { key: "Mod-i", run: (v) => { applyFormat(v, "italic"); return true; } },
            { key: "Mod-k", run: (v) => { applyFormat(v, "code"); return true; } },
            ...defaultKeymap,
            ...historyKeymap,
          ]),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) setValue(u.state.doc.toString());
          }),
        ],
      }),
      parent,
    });
    viewRef.current = view;
    return () => {
      viewRef.current = null;
      view.destroy();
    };
    // 只在挂载时创建；initial 变化由父组件的 key 重挂载处理
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    const view = viewRef.current;
    if (!autoFocus || !view) return;
    view.focus();
    view.dispatch({ selection: { anchor: view.state.doc.length } });
  }, [autoFocus]);

  useEffect(() => {
    if (!closeOnOutsideClick || !onCancel) return;
    const onDown = (e: MouseEvent) => {
      if (liveRef.current.busy || rootRef.current?.contains(e.target as Node)) return;
      if (liveRef.current.value === initial) onCancel();
      else submitRef.current();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  });

  const fmt = (kind: FormatKind) => () => {
    const view = viewRef.current;
    if (view) applyFormat(view, kind);
  };

  return (
    <div className="editor" ref={rootRef}>
      <div className="cm-host" ref={hostRef} />
      <div className="editor-bar">
        <div className="editor-tools">
          <button type="button" className="icon-btn" title="标签" aria-label="标签" onClick={fmt("tag")}>
            <IconTag size={15} />
          </button>
          <button type="button" className="icon-btn" title="加粗" aria-label="加粗" onClick={fmt("bold")}>
            <IconBold size={15} />
          </button>
          <button type="button" className="icon-btn" title="无序列表" aria-label="无序列表" onClick={fmt("list")}>
            <IconList size={15} />
          </button>
          <button type="button" className="icon-btn" title="有序列表" aria-label="有序列表" onClick={fmt("ordered")}>
            <IconListOrdered size={15} />
          </button>
          <button type="button" className="icon-btn" title="行内代码" aria-label="行内代码" onClick={fmt("code")}>
            <IconCode size={15} />
          </button>
        </div>
        <div className="editor-actions">
          <span className="hint">{MOD_SUBMIT_HINT}</span>
          {onCancel && (
            <button type="button" className="btn btn-ghost" onClick={onCancel}>
              取消
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary"
            disabled={(!value.trim() && !allowEmpty) || busy}
            onClick={() => submitRef.current()}
          >
            {submitLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
