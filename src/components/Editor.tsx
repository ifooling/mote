import { useEffect, useRef, useState } from "react";
import { autocompletion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { EditorState } from "@codemirror/state";
import { drawSelection, EditorView, keymap, placeholder as placeholderExt } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { searchEmojis } from "../emoji";
import { livePreview } from "../editor/live-preview";
import type { UploadImage } from "../api";
import {
  ATTACHMENT_URL_PREFIX,
  IMAGE_ACCEPT,
  MAX_IMAGES,
  MAX_IMAGE_BYTES,
  MAX_UPLOAD_BYTES,
  looksLikeImage,
  newAttachmentId,
} from "../../shared/attachments";
import { IconBold, IconCode, IconImage, IconList, IconListOrdered, IconTag } from "./Icons";

interface Props {
  initial?: string;
  placeholder?: string;
  submitLabel?: string;
  autoFocus?: boolean;
  /** 父组件递增这个值来把焦点移到编辑器（⌘K 命令面板「新建笔记」用） */
  focusSignal?: number;
  /** images 是这次新插入正文、随提交一起上传的图片（正文里已经有它们的 Markdown 地址） */
  onSubmit: (content: string, images: UploadImage[]) => Promise<void>;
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

/** 待上传的图片：Markdown 已经插进正文，发送时才上传文件 */
interface PendingImage extends UploadImage {
  /** 本地 blob 地址，正文里的图片 widget 用它预览 */
  preview: string;
  /** 正文里的图片地址 */
  url: string;
}

const imageMarkdown = (url: string) => `![图片](${url})`;

export function Editor({
  initial = "",
  placeholder = "现在的想法是…",
  submitLabel = "发送",
  autoFocus,
  focusSignal,
  allowEmpty,
  onSubmit,
  onCancel,
  closeOnOutsideClick,
  tagOptions,
}: Props) {
  const [value, setValue] = useState(initial);
  const [busy, setBusy] = useState(false);
  const [files, setFiles] = useState<PendingImage[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const focusSignalRef = useRef(0);

  // keymap 里的回调只创建一次，所以用 ref 拿最新的 props / state
  const liveRef = useRef({ value, busy, files, allowEmpty: Boolean(allowEmpty) });
  liveRef.current = { value, busy, files, allowEmpty: Boolean(allowEmpty) };
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  // live preview 里删掉待上传图片时，把文件从 state 里一并回收
  const previewsRef = useRef(new Map<string, string>());
  const removePendingRef = useRef<(url: string) => void>(() => {});
  removePendingRef.current = (url) => {
    const preview = previewsRef.current.get(url);
    if (!preview) return;
    previewsRef.current.delete(url);
    URL.revokeObjectURL(preview);
    setFiles((prev) => prev.filter((f) => f.url !== url));
  };
  const tagOptionsRef = useRef(tagOptions ?? []);
  tagOptionsRef.current = tagOptions ?? [];
  const submitRef = useRef<() => void>(() => {});

  async function submit() {
    const cur = liveRef.current;
    // 以编辑器里的真实文本为准，避免 setValue 还没重渲染时拿到旧值
    const content = viewRef.current?.state.doc.toString() ?? cur.value;
    // 只传正文里还留着的图片：用户删掉 Markdown 行就别白传了
    const images = cur.files.filter((f) => content.includes(f.url)).map((f) => ({ id: f.id, file: f.file }));
    if ((!content.trim() && !cur.allowEmpty && !images.length) || cur.busy) return;
    setBusy(true);
    liveRef.current.busy = true; // 立即挡住重复提交（setBusy 要等下一次渲染）
    try {
      await onSubmit(content, images);
      clearImages();
      // 新建模式（无取消按钮）提交后重置为初始内容；编辑模式由父组件关闭
      if (!onCancel) {
        setValue(initial);
        const view = viewRef.current;
        if (view) view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: initial } });
      }
    } catch (e) {
      // 上传失败（体积 / 格式 / 网络）或正文校验失败：提示一下，编辑器和待上传图片都留着，方便重试
      window.alert(e instanceof Error ? e.message : String(e));
    } finally {
      liveRef.current.busy = false;
      setBusy(false);
    }
  }
  submitRef.current = submit;

  function clearImages() {
    previewsRef.current.clear();
    setFiles((prev) => {
      for (const f of prev) URL.revokeObjectURL(f.preview);
      return [];
    });
  }

  /** 在光标处插入图片 Markdown（独占一行）；没有 view 时退回拼到末尾 */
  function insertImageMarkdown(urls: string[]) {
    const text = urls.map(imageMarkdown).join("\n");
    const view = viewRef.current;
    if (!view) {
      setValue((v) => (v && !v.endsWith("\n") ? v + "\n" : v) + text + "\n");
      return;
    }
    const { state } = view;
    const sel = state.selection.main;
    const before = sel.from > 0 && state.sliceDoc(sel.from - 1, sel.from) !== "\n" ? "\n" : "";
    const next = sel.to < state.doc.length ? state.sliceDoc(sel.to, sel.to + 1) : "";
    // 图片独占一行；文末补一个换行，这样光标落在下一行，图片行立刻收成预览
    const after = next === "\n" ? "" : "\n";
    const insert = before + text + after;
    view.dispatch({
      changes: { from: sel.from, to: sel.to, insert },
      selection: { anchor: sel.from + insert.length + (next === "\n" ? 1 : 0) },
      scrollIntoView: true,
    });
    view.focus();
  }

  function addImages(list: Iterable<File>) {
    const all = [...list];
    const picked = all.filter(looksLikeImage);
    if (!picked.length) {
      // 选了文件但格式不支持（如 HEIC / SVG）：得给个提示，否则看起来像没反应
      if (all.length) window.alert("只支持 JPG / PNG / GIF / WebP / AVIF 图片");
      return;
    }
    const room = MAX_IMAGES - liveRef.current.files.length;
    if (room <= 0) {
      window.alert(`每条笔记最多 ${MAX_IMAGES} 张图片`);
      return;
    }
    const accepted: File[] = [];
    for (const file of picked.slice(0, room)) {
      if (file.size > MAX_IMAGE_BYTES) {
        window.alert(`「${file.name || "图片"}」超过 ${MAX_IMAGE_BYTES / 1024 / 1024} MB，已跳过`);
        continue;
      }
      accepted.push(file);
    }
    if (picked.length > room) window.alert(`每条笔记最多 ${MAX_IMAGES} 张图片，多出的已忽略`);
    const total = [...liveRef.current.files.map((f) => f.file), ...accepted].reduce((n, f) => n + f.size, 0);
    if (total > MAX_UPLOAD_BYTES) {
      window.alert(`一次最多上传 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB，请分批保存`);
      return;
    }
    if (!accepted.length) return;
    const pending: PendingImage[] = accepted.map((file) => {
      const id = newAttachmentId();
      return { id, file, preview: URL.createObjectURL(file), url: `${ATTACHMENT_URL_PREFIX}${id}` };
    });
    // 先把 blob 预览登记好，再插入 Markdown；装饰层同步就能拿到预览，不会闪一下 404
    for (const item of pending) previewsRef.current.set(item.url, item.preview);
    setFiles((prev) => [...prev, ...pending]);
    insertImageMarkdown(pending.map((p) => p.url));
  }

  // 粘贴 / 拖拽进来的文件交给 addImages；事件只注册一次，用 ref 拿到最新的状态
  const addImagesRef = useRef(addImages);
  addImagesRef.current = addImages;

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
          livePreview({
            pendingPreview: (url) => previewsRef.current.get(url),
            onImageRemoved: (url) => removePendingRef.current(url),
          }),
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
            { key: "Mod-Shift-k", run: (v) => { applyFormat(v, "code"); return true; } },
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
    if (!focusSignal) return;
    if (focusSignal === focusSignalRef.current) return;
    focusSignalRef.current = focusSignal;
    const view = viewRef.current;
    if (!view) return;
    view.focus();
    view.dispatch({ selection: { anchor: view.state.doc.length } });
    rootRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [focusSignal]);

  useEffect(() => {
    if (!closeOnOutsideClick || !onCancel) return;
    const onDown = (e: MouseEvent) => {
      if (liveRef.current.busy || rootRef.current?.contains(e.target as Node)) return;
      const pending = liveRef.current.files.some((f) => liveRef.current.value.includes(f.url));
      if (liveRef.current.value === initial && !pending) onCancel();
      else submitRef.current();
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  });

  // 粘贴 / 拖拽图片：capture 阶段拦下来，免得 CodeMirror 把图片当文本插进去
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onPaste = (e: ClipboardEvent) => {
      const list = e.clipboardData?.files;
      if (!list?.length) return;
      e.preventDefault();
      addImagesRef.current(list);
    };
    const onDragOver = (e: DragEvent) => {
      if (!e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    };
    const onDrop = (e: DragEvent) => {
      const list = e.dataTransfer?.files;
      if (!list?.length) return;
      e.preventDefault();
      e.stopPropagation();
      addImagesRef.current(list);
    };
    el.addEventListener("paste", onPaste, true);
    el.addEventListener("dragover", onDragOver);
    el.addEventListener("drop", onDrop);
    return () => {
      el.removeEventListener("paste", onPaste, true);
      el.removeEventListener("dragover", onDragOver);
      el.removeEventListener("drop", onDrop);
    };
  }, []);

  // 卸载时释放预览用的 blob 地址
  useEffect(
    () => () => {
      for (const preview of previewsRef.current.values()) URL.revokeObjectURL(preview);
      previewsRef.current.clear();
      for (const f of liveRef.current.files) URL.revokeObjectURL(f.preview);
    },
    [],
  );

  const fmt = (kind: FormatKind) => () => {
    const view = viewRef.current;
    if (view) applyFormat(view, kind);
  };

  // 正文里还留着 Markdown 的待上传图片（用退格删掉图片行时，state 里的文件就不再提示）
  const attachedFiles = files.filter((f) => value.includes(f.url));

  return (
    <div className="editor" ref={rootRef}>
      <div className="cm-host" ref={hostRef} />
      {attachedFiles.length > 0 && (
        <div className="editor-files">
          <span className="editor-files-hint muted small">
            已插入正文 · {attachedFiles.length} 张待上传（单张最大 {MAX_IMAGE_BYTES / 1024 / 1024} MB，可在正文里删除）
          </span>
        </div>
      )}
      <div className="editor-bar">
        <div className="editor-tools">
          <button type="button" className="icon-btn" title="标签" aria-label="标签" onClick={fmt("tag")}>
            <IconTag size={15} />
          </button>
          <button
            type="button"
            className="icon-btn"
            title="添加图片（也可以直接粘贴或拖进来）"
            aria-label="添加图片"
            onClick={() => fileInputRef.current?.click()}
          >
            <IconImage size={15} />
          </button>
          <input
            ref={fileInputRef}
            type="file"
            accept={IMAGE_ACCEPT}
            multiple
            hidden
            onChange={(e) => {
              addImages(e.target.files ?? []);
              e.target.value = "";
            }}
          />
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
            disabled={(!value.trim() && !allowEmpty && attachedFiles.length === 0) || busy}
            onClick={() => submitRef.current()}
          >
            {busy && attachedFiles.length > 0 ? "上传中…" : submitLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
