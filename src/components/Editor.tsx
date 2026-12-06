import { useEffect, useRef, useState } from "react";
import { autocompletion, type CompletionContext, type CompletionResult } from "@codemirror/autocomplete";
import { defaultKeymap, history, historyKeymap, indentLess, indentMore } from "@codemirror/commands";
import { markdown, markdownLanguage } from "@codemirror/lang-markdown";
import { HighlightStyle, syntaxHighlighting, syntaxTree } from "@codemirror/language";
import { EditorState, type ChangeSpec } from "@codemirror/state";
import { drawSelection, EditorView, keymap, placeholder as placeholderExt } from "@codemirror/view";
import { tags } from "@lezer/highlight";
import { livePreview } from "../editor/live-preview";
import { clearDraftImages, loadDraftImages, saveDraftImages } from "../draft-images";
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
import { IconBold, IconCheckSquare, IconCode, IconImage, IconList, IconListOrdered, IconTag } from "./Icons";
import { toast } from "../toast";

interface Props {
  initial?: string;
  placeholder?: string;
  submitLabel?: string;
  autoFocus?: boolean;
  /** 父组件递增这个值来把焦点移到编辑器（⌘K 命令面板「新建笔记」用） */
  focusSignal?: number;
  /** 自动聚焦时光标落在正文的相对位置（0~1，默认 1 即文末）；按点击处传入可以避免光标带动页面滚动 */
  caretRatio?: number;
  /** images 是这次新插入正文、随提交一起上传的图片（正文里已经有它们的 Markdown 地址） */
  onSubmit: (content: string, images: UploadImage[]) => Promise<void>;
  /** 带附件的 memo 允许清空正文 */
  allowEmpty?: boolean;
  onCancel?: () => void;
  /** 点击编辑器外部时：内容没改就取消，改过就保存（用于卡片内编辑，避免双击误触后一直停在编辑态） */
  closeOnOutsideClick?: boolean;
  /** 现有标签，用于 # 之后的自动补全 */
  tagOptions?: string[];
  /** 本地草稿存储键（传入后自动持久化到 localStorage，刷新或切换页面不丢未发送内容） */
  draftKey?: string;
}

/**
 * 编辑器里的轻量语法着色（与 live-preview.ts 配合，避免样式冲突）：
 * - processingInstruction 统一弱化展开源码时的 ## / ** / > / []() 等标记
 * - 引用、加粗、链接等主样式交由 live-preview.ts 精准控制，避免误染图片或覆盖引用正文颜色
 */
const editorHighlight = HighlightStyle.define([
  {
    tag: tags.processingInstruction,
    color: "var(--muted)",
    fontWeight: "400",
    fontStyle: "normal",
    textDecoration: "none",
  },
  { tag: tags.emphasis, fontStyle: "italic" },
  { tag: tags.strikethrough, textDecoration: "line-through" },
  {
    tag: [tags.heading1, tags.heading2, tags.heading3, tags.heading4, tags.heading5, tags.heading6],
    fontWeight: "600",
    color: "var(--text)",
  },
  { tag: tags.url, color: "var(--accent)" },
  { tag: tags.monospace, fontFamily: "var(--font-mono)", color: "var(--text-2)" },
  { tag: [tags.comment, tags.meta, tags.labelName], color: "var(--muted)" },
]);

type FormatKind = "bold" | "italic" | "list" | "ordered" | "task" | "code" | "tag";

const BULLET_MARK_RE = /^[-*+]$/;
const ORDERED_MARK_RE = /^\d{1,9}[.)]$/;
/** 列表行前缀：缩进 + 列表标记 + 分隔空白 + 可选任务框（[ ] / [x]） */
const LIST_PREFIX_RE = /^([ \t]*)([-*+]|\d{1,9}[.)])([ \t]+)(\[[ xX]\](?:[ \t]+|$))?/;

/** 行前缀是否属于目标类型：任务行的标记仍是无序/有序列表，所以按任务框单独判断 */
function matchesKind(m: RegExpExecArray | null, kind: FormatKind): boolean {
  if (!m) return false;
  if (kind === "task") return Boolean(m[4]);
  if (kind === "ordered") return ORDERED_MARK_RE.test(m[2]);
  return BULLET_MARK_RE.test(m[2]);
}

/** 检查选区紧邻外侧是否已经包了指定行内标记（避免把 ** 拆成单个 *） */
function hasOuterMark(state: EditorState, from: number, to: number, mark: string, kind: FormatKind): boolean {
  const len = mark.length;
  if (from < len || to + len > state.doc.length) return false;
  if (state.sliceDoc(from - len, from) !== mark || state.sliceDoc(to, to + len) !== mark) return false;
  if (kind === "italic") {
    // 紧邻外侧如果是 ** 而非 ***，说明这是加粗而非斜体，不要拆开
    const before2 = from >= 2 ? state.sliceDoc(from - 2, from) : "";
    const after2 = to + 2 <= state.doc.length ? state.sliceDoc(to, to + 2) : "";
    const before3 = from >= 3 ? state.sliceDoc(from - 3, from) : "";
    const after3 = to + 3 <= state.doc.length ? state.sliceDoc(to, to + 3) : "";
    if (before2 === "**" && after2 === "**" && !(before3 === "***" && after3 === "***")) return false;
  }
  return true;
}

/** 在选区两侧切换包裹标记，或在多行行首切换列表前缀 */
function applyFormat(view: EditorView, kind: FormatKind) {
  const { state } = view;
  const sel = state.selection.main;
  if (kind === "bold" || kind === "italic" || kind === "code") {
    const mark = kind === "bold" ? "**" : kind === "code" ? "`" : "*";
    const len = mark.length;
    const text = state.sliceDoc(sel.from, sel.to);

    // 情况 1：选区本身首尾就是对应标记 -> 取消包裹
    if (
      text.length >= len * 2 &&
      text.startsWith(mark) &&
      text.endsWith(mark) &&
      !(kind === "italic" && text.startsWith("**") && text.endsWith("**") && !text.startsWith("***"))
    ) {
      const inner = text.slice(len, text.length - len);
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: inner },
        selection: { anchor: sel.from, head: sel.from + inner.length },
      });
    } else if (hasOuterMark(state, sel.from, sel.to, mark, kind)) {
      // 情况 2：选区紧邻外侧就是对应标记 -> 剥掉外侧标记
      view.dispatch({
        changes: [
          { from: sel.from - len, to: sel.from, insert: "" },
          { from: sel.to, to: sel.to + len, insert: "" },
        ],
        selection: { anchor: sel.from - len, head: sel.to - len },
      });
    } else {
      // 情况 3：包裹标记；有选区时保留选中原文字，方便立刻再按一次取消
      view.dispatch({
        changes: { from: sel.from, to: sel.to, insert: mark + text + mark },
        selection: text
          ? { anchor: sel.from + len, head: sel.to + len }
          : { anchor: sel.from + len },
      });
    }
  } else if (kind === "tag") {
    const prev = sel.from > 0 ? state.sliceDoc(sel.from - 1, sel.from) : "";
    const ins = (prev && !/\s/.test(prev) ? " " : "") + "#";
    view.dispatch({ changes: { from: sel.from, insert: ins }, selection: { anchor: sel.from + ins.length } });
  } else {
    // 列表 / 任务：支持多行批量切换；所选行全部已是同类时取消前缀（任务只去掉 [ ]，保留列表标记）
    const first = state.doc.lineAt(sel.from).number;
    const last = state.doc.lineAt(Math.max(sel.from, sel.to > sel.from ? sel.to - 1 : sel.to)).number;
    const lines = [];
    for (let n = first; n <= last; n++) lines.push(state.doc.line(n));
    const prefixes = lines.map((l) => LIST_PREFIX_RE.exec(l.text));
    const allMatch = prefixes.every((m) => matchesKind(m, kind));

    const changes: ChangeSpec[] = [];
    let delta = 0;
    let firstDelta = 0;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const m = prefixes[i];
      if (allMatch) {
        // 保留缩进；任务额外保留列表标记，避免留下没有列表项的 [ ]
        const keep = kind === "task" ? m![1].length + m![2].length + m![3].length : m![1].length;
        const removeLen = m![0].length - keep;
        changes.push({ from: line.from + keep, to: line.from + m![0].length, insert: "" });
        if (i === 0) firstDelta = -removeLen;
        delta -= removeLen;
      } else if (matchesKind(m, kind)) {
        // 已经是同类，保持原样
      } else if (kind === "task") {
        // 有列表标记就在标记后补任务框，否则连标记一起加
        const from = line.from + (m ? m[0].length : /^[ \t]*/.exec(line.text)?.[0].length ?? 0);
        const ins = m ? "[ ] " : "- [ ] ";
        changes.push({ from, to: from, insert: ins });
        if (i === 0) firstDelta = ins.length;
        delta += ins.length;
      } else {
        // 只替换列表标记本身，保留缩进与已有任务框
        const markerEnd = m ? m[1].length + m[2].length + m[3].length : 0;
        const prefix = kind === "list" ? "- " : `${i + 1}. `;
        const from = m ? line.from + m[1].length : line.from + (/^[ \t]*/.exec(line.text)?.[0].length ?? 0);
        const to = m ? line.from + markerEnd : from;
        changes.push({ from, to, insert: prefix });
        const d = prefix.length - (to - from);
        if (i === 0) firstDelta = d;
        delta += d;
      }
    }
    if (changes.length) {
      view.dispatch({
        changes,
        selection: sel.empty
          ? { anchor: Math.max(0, sel.to + delta) }
          : { anchor: Math.max(0, sel.from + firstDelta), head: Math.max(0, sel.to + delta) },
      });
    }
  }
  view.focus();
}

/** 仅在列表项、代码块或存在选区时拦截 Tab / Shift-Tab 缩进，普通段落保留浏览器无障碍焦点切换 */
function inIndentableContext(state: EditorState): boolean {
  if (state.selection.ranges.some((r) => !r.empty)) return true;
  const tree = syntaxTree(state);
  for (const r of state.selection.ranges) {
    for (let node: ReturnType<typeof tree.resolveInner> | null = tree.resolveInner(r.from, -1); node; node = node.parent) {
      if (node.name === "ListItem" || node.name === "FencedCode" || node.name === "CodeBlock") return true;
    }
  }
  return false;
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

/** `:` 后面按标准 Emoji 短代码补全；按需动态加载全量搜索元数据，至少输入 1 个字符且前面非字母/数字 */
async function emojiSource(ctx: CompletionContext): Promise<CompletionResult | null> {
  const match = ctx.matchBefore(/(?:^|[^a-zA-Z0-9_/]):([a-z0-9_+-]+)$/i);
  if (!match) return null;
  const colonIdx = match.text.lastIndexOf(":");
  const query = match.text.slice(colonIdx + 1);
  const { searchEmojis } = await import("../emoji-search");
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

function readDraft(key?: string): string | null {
  if (!key) return null;
  try {
    const v = localStorage.getItem(key);
    return v && v.trim() ? v : null;
  } catch {
    return null;
  }
}

function writeDraft(key: string | undefined, value: string, initial: string) {
  if (!key) return;
  try {
    if (!value.trim() || value.trim() === initial.trim()) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch {
    /* 隐私模式或配额满时静默忽略 */
  }
}

function clearDraft(key?: string) {
  if (!key) return;
  try {
    localStorage.removeItem(key);
  } catch {
    /* 忽略 */
  }
}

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
  draftKey,
  caretRatio = 1,
}: Props) {
  const initialDraft = readDraft(draftKey);
  const startDoc = initialDraft ?? initial;
  // 只把 UI 真正需要的轻量状态放进 React state，避免每敲一个字都触发全组件重渲染
  const [hasText, setHasText] = useState(() => startDoc.trim().length > 0);
  const [draftSaved, setDraftSaved] = useState(() => Boolean(initialDraft && initialDraft.trim() !== initial.trim()));
  const [pendingCount, setPendingCount] = useState(0);
  const [busy, setBusy] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const focusSignalRef = useRef(0);

  // 文档真实内容、待上传文件、blob 预览缓存都由 ref 维护，删除图片后不立即 revoke，以便 Ctrl+Z 撤销恢复
  const docTextRef = useRef(startDoc);
  const initialRef = useRef(initial);
  const prevInitialRef = useRef(initial);
  const draftKeyRef = useRef(draftKey);
  draftKeyRef.current = draftKey;
  const draftTimerRef = useRef<number | null>(null);
  /** 标记草稿已被显式清空或由其他标签页同步清空，卸载时不再写回覆盖 */
  const skipDraftFlushRef = useRef(false);
  const filesRef = useRef<PendingImage[]>([]);
  const previewsRef = useRef(new Map<string, string>());
  const liveRef = useRef({ busy, allowEmpty: Boolean(allowEmpty) });
  liveRef.current = { busy, allowEmpty: Boolean(allowEmpty) };
  const cancelRef = useRef(onCancel);
  cancelRef.current = onCancel;
  const tagOptionsRef = useRef(tagOptions ?? []);
  tagOptionsRef.current = tagOptions ?? [];
  const caretRatioRef = useRef(caretRatio);
  caretRatioRef.current = caretRatio;
  const submitRef = useRef<() => void>(() => {});

  function currentDoc(): string {
    return viewRef.current?.state.doc.toString() ?? docTextRef.current;
  }

  function activePendingFiles(content: string): PendingImage[] {
    const list = filesRef.current;
    return list.length ? list.filter((f) => content.includes(f.url)) : [];
  }

  function syncUiState(content: string) {
    docTextRef.current = content;
    setHasText(content.trim().length > 0);
    setPendingCount(activePendingFiles(content).length);
    if (draftKeyRef.current) {
      skipDraftFlushRef.current = false;
      const hasDraft = Boolean(content.trim() && content.trim() !== initialRef.current.trim());
      setDraftSaved(hasDraft);
      if (draftTimerRef.current !== null) window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = window.setTimeout(() => {
        draftTimerRef.current = null;
        writeDraft(draftKeyRef.current, docTextRef.current, initialRef.current);
      }, 300);
    }
  }

  function discardDraft() {
    skipDraftFlushRef.current = true;
    if (draftTimerRef.current !== null) {
      window.clearTimeout(draftTimerRef.current);
      draftTimerRef.current = null;
    }
    clearDraft(draftKeyRef.current);
    if (draftKeyRef.current) void clearDraftImages(draftKeyRef.current);
    setDraftSaved(false);
    clearImages();
    const next = initialRef.current;
    const view = viewRef.current;
    if (view) {
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next } });
      view.focus();
    } else {
      docTextRef.current = next;
      setHasText(next.trim().length > 0);
    }
  }

  async function submit() {
    const cur = liveRef.current;
    const content = currentDoc();
    // 只传正文里还留着的图片：用户删掉 Markdown 行就别白传了
    const images = activePendingFiles(content).map((f) => ({ id: f.id, file: f.file }));
    if ((!content.trim() && !cur.allowEmpty && !images.length) || cur.busy) return;
    setBusy(true);
    liveRef.current.busy = true; // 立即挡住重复提交（setBusy 要等下一次渲染）
    try {
      await onSubmit(content, images);
      skipDraftFlushRef.current = true;
      if (draftTimerRef.current !== null) {
        window.clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      clearDraft(draftKeyRef.current);
      if (draftKeyRef.current) void clearDraftImages(draftKeyRef.current);
      setDraftSaved(false);
      clearImages();
      // 新建模式（无取消按钮）提交后重置为当前初始内容；编辑模式由父组件关闭
      if (!cancelRef.current) {
        const next = initialRef.current;
        const view = viewRef.current;
        if (view) {
          view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next } });
        } else {
          docTextRef.current = next;
          setHasText(next.trim().length > 0);
        }
      }
    } catch (e) {
      // 上传失败（体积 / 格式 / 网络）或正文校验失败：提示一下，编辑器和待上传图片都留着，方便重试
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      liveRef.current.busy = false;
      setBusy(false);
    }
  }
  submitRef.current = submit;

  function clearImages() {
    for (const f of filesRef.current) URL.revokeObjectURL(f.preview);
    filesRef.current = [];
    previewsRef.current.clear();
    setPendingCount(0);
  }

  /** 在光标处插入图片 Markdown（独占一行）；没有 view 时退回拼到末尾 */
  function insertImageMarkdown(urls: string[]) {
    const text = urls.map(imageMarkdown).join("\n");
    const view = viewRef.current;
    if (!view) {
      const v = docTextRef.current;
      syncUiState((v && !v.endsWith("\n") ? v + "\n" : v) + text + "\n");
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
      if (all.length) toast.error("只支持 JPG / PNG / GIF / WebP / AVIF 图片");
      return;
    }
    // 配额以正文里仍然保留的图片为准（退格或点 × 删除后立即释放额度）
    const active = activePendingFiles(currentDoc());
    const room = MAX_IMAGES - active.length;
    if (room <= 0) {
      toast.error(`每条笔记最多 ${MAX_IMAGES} 张图片`);
      return;
    }
    const accepted: File[] = [];
    for (const file of picked.slice(0, room)) {
      if (file.size > MAX_IMAGE_BYTES) {
        toast.error(`「${file.name || "图片"}」超过 ${MAX_IMAGE_BYTES / 1024 / 1024} MB，已跳过`);
        continue;
      }
      accepted.push(file);
    }
    if (picked.length > room) toast.info(`每条笔记最多 ${MAX_IMAGES} 张图片，多出的已忽略`);
    const total = [...active.map((f) => f.file), ...accepted].reduce((n, f) => n + f.size, 0);
    if (total > MAX_UPLOAD_BYTES) {
      toast.error(`一次最多上传 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB，请分批保存`);
      return;
    }
    if (!accepted.length) return;
    const pending: PendingImage[] = accepted.map((file) => {
      const id = newAttachmentId();
      return { id, file, preview: URL.createObjectURL(file), url: `${ATTACHMENT_URL_PREFIX}${id}` };
    });
    // 先把 blob 预览登记好，再插入 Markdown；装饰层同步就能拿到预览，不会闪一下 404
    for (const item of pending) previewsRef.current.set(item.url, item.preview);
    filesRef.current = [...filesRef.current, ...pending];
    if (draftKeyRef.current) {
      void saveDraftImages(
        draftKeyRef.current,
        pending.map((p) => ({ id: p.id, file: p.file })),
      );
    }
    insertImageMarkdown(pending.map((p) => p.url));
  }

  // 粘贴 / 拖拽进来的文件交给 addImages；事件只注册一次，用 ref 拿到最新的状态
  const addImagesRef = useRef(addImages);
  addImagesRef.current = addImages;
  const syncUiRef = useRef(syncUiState);
  syncUiRef.current = syncUiState;

  useEffect(() => {
    const parent = hostRef.current;
    if (!parent) return;
    const view = new EditorView({
      state: EditorState.create({
        doc: docTextRef.current,
        extensions: [
          history(),
          drawSelection(),
          EditorView.lineWrapping,
          // 粘贴链接保持原样，不自动改写成 [url](url)；关闭无用的 HTML 标签补全
          markdown({ base: markdownLanguage, pasteURLAsLink: false, completeHTMLTags: false }),
          livePreview({
            pendingPreview: (url) => previewsRef.current.get(url),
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
            {
              key: "Tab",
              run: (v) => (inIndentableContext(v.state) ? indentMore(v) : false),
            },
            {
              key: "Shift-Tab",
              run: (v) => (inIndentableContext(v.state) ? indentLess(v) : false),
            },
            ...defaultKeymap,
            ...historyKeymap,
          ]),
          EditorView.updateListener.of((u) => {
            if (u.docChanged) syncUiRef.current(u.state.doc.toString());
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
    // scrollIntoView: false —— 光标按调用方给的相对位置落（默认文末方便续写），但不要顺带把页面 / 内层滚动条滚一遍
    const doc = view.state.doc;
    let anchor = Math.round(Math.min(1, Math.max(0, caretRatioRef.current)) * doc.length);
    // 比例换算出来的位置可能正好落在 emoji 的代理对中间，回退一格
    if (anchor > 0 && anchor < doc.length && /[\uD800-\uDBFF]/.test(doc.sliceString(anchor - 1, anchor))) anchor -= 1;
    view.dispatch({ selection: { anchor }, scrollIntoView: false });
  }, [autoFocus]);

  useEffect(() => {
    if (!focusSignal) return;
    if (focusSignal === focusSignalRef.current) return;
    focusSignalRef.current = focusSignal;
    const view = viewRef.current;
    if (!view) return;
    view.focus();
    view.dispatch({ selection: { anchor: view.state.doc.length }, scrollIntoView: false });
    rootRef.current?.scrollIntoView({ behavior: "smooth", block: "center" });
  }, [focusSignal]);

  // 恢复草稿时从 IndexedDB 同步还原未上传图片的 File 与 blob 预览，防止刷新后正文图片 404 裂图
  useEffect(() => {
    if (!draftKey || !initialDraft) return;
    let alive = true;
    loadDraftImages(draftKey).then((stored) => {
      if (!alive || !stored.length) return;
      const content = currentDoc();
      const existing = new Set(filesRef.current.map((f) => f.id));
      const restored: PendingImage[] = [];
      for (const item of stored) {
        const url = `${ATTACHMENT_URL_PREFIX}${item.id}`;
        if (existing.has(item.id) || !content.includes(url)) continue;
        const preview = URL.createObjectURL(item.file);
        previewsRef.current.set(url, preview);
        restored.push({ id: item.id, file: item.file, preview, url });
      }
      if (!restored.length) return;
      filesRef.current = [...filesRef.current, ...restored];
      setPendingCount(activePendingFiles(currentDoc()).length);
      // 触发一次空选区刷新，让 live-preview 图片 widget 立即使用还原的本地 blob 预览
      const view = viewRef.current;
      if (view) view.dispatch({ selection: view.state.selection });
    });
    return () => {
      alive = false;
    };
  }, [draftKey]);

  // 多标签页草稿同步：其他标签页已发送或丢弃草稿时同步清理，防止旧标签页关闭时把旧草稿写回“复活”
  useEffect(() => {
    if (!draftKey) return;
    const onStorage = (e: StorageEvent) => {
      if (e.key !== draftKey) return;
      if (e.newValue === null) {
        skipDraftFlushRef.current = true;
        if (draftTimerRef.current !== null) {
          window.clearTimeout(draftTimerRef.current);
          draftTimerRef.current = null;
        }
        clearImages();
        setDraftSaved(false);
        const next = initialRef.current;
        const view = viewRef.current;
        if (view && view.state.doc.toString() !== next) {
          view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: next } });
        } else {
          docTextRef.current = next;
          setHasText(next.trim().length > 0);
        }
      }
    };
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, [draftKey]);

  useEffect(() => {
    if (!closeOnOutsideClick) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (!cancelRef.current || liveRef.current.busy || !target || rootRef.current?.contains(target)) return;
      // 忽略点击在 body Portal（Toast、确认弹窗、灯箱等）上的交互，防止误关编辑器
      if (target.closest(".toast-host, .dialog-backdrop, .lightbox, [role='dialog'], [role='alertdialog']")) return;
      const content = viewRef.current?.state.doc.toString() ?? docTextRef.current;
      const pending = filesRef.current.some((f) => content.includes(f.url));
      if (content === initial && !pending) {
        skipDraftFlushRef.current = true;
        clearDraft(draftKeyRef.current);
        if (draftKeyRef.current) void clearDraftImages(draftKeyRef.current);
        cancelRef.current();
      } else {
        submitRef.current();
      }
    };
    document.addEventListener("mousedown", onDown);
    return () => document.removeEventListener("mousedown", onDown);
  }, [closeOnOutsideClick, initial]);

  // 粘贴 / 拖拽图片（兼容 clipboardData.items）& 选中文本粘贴 URL 自动生成 Markdown 链接
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onPaste = (e: ClipboardEvent) => {
      const cd = e.clipboardData;
      if (!cd) return;
      const files: File[] = [];
      if (cd.files?.length) {
        files.push(...cd.files);
      } else if (cd.items?.length) {
        for (const item of cd.items) {
          if (item.kind === "file") {
            const f = item.getAsFile();
            if (f) files.push(f);
          }
        }
      }
      if (files.length) {
        e.preventDefault();
        addImagesRef.current(files);
        return;
      }
      // 选中普通文本时粘贴 http(s) 链接，自动包成 [选中文本](url)
      const view = viewRef.current;
      const pastedText = cd.getData("text/plain")?.trim();
      if (view && pastedText && /^https?:\/\/\S+$/i.test(pastedText)) {
        const sel = view.state.selection.main;
        if (!sel.empty) {
          const selected = view.state.sliceDoc(sel.from, sel.to);
          if (selected.trim() && !selected.includes("\n") && !/^https?:\/\//i.test(selected.trim())) {
            e.preventDefault();
            const mdLink = `[${selected}](${pastedText})`;
            view.dispatch({
              changes: { from: sel.from, to: sel.to, insert: mdLink },
              selection: { anchor: sel.from + mdLink.length },
            });
          }
        }
      }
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

  // 切换标签时同步 initial：仅在编辑器为空或仍等于旧默认标签时替换，避免冲掉用户已写的正文
  useEffect(() => {
    const prev = prevInitialRef.current;
    initialRef.current = initial;
    prevInitialRef.current = initial;
    if (prev === initial) return;
    const cur = currentDoc();
    const hasPending = activePendingFiles(cur).length > 0;
    if (hasPending) return;
    if (!cur.trim() || cur.trim() === prev.trim()) {
      const view = viewRef.current;
      if (view) {
        view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: initial } });
      } else {
        docTextRef.current = initial;
        setHasText(initial.trim().length > 0);
      }
    }
  }, [initial]);

  // 刷新或关闭标签页前：有未保存正文或待上传图片时弹出浏览器离开确认，并立即把草稿落盘
  useEffect(() => {
    const onBeforeUnload = (e: BeforeUnloadEvent) => {
      const content = currentDoc();
      const hasPending = activePendingFiles(content).length > 0;
      const dirty = cancelRef.current
        ? content !== initialRef.current || hasPending
        : Boolean((content.trim() && content.trim() !== initialRef.current.trim()) || hasPending);
      if (draftKeyRef.current) writeDraft(draftKeyRef.current, content, initialRef.current);
      if (!dirty) return;
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, []);

  // 卸载时立即落盘草稿并释放预览用的 blob 地址
  useEffect(
    () => () => {
      if (draftTimerRef.current !== null) {
        window.clearTimeout(draftTimerRef.current);
        draftTimerRef.current = null;
      }
      if (draftKeyRef.current && !skipDraftFlushRef.current) {
        writeDraft(draftKeyRef.current, docTextRef.current, initialRef.current);
      }
      for (const preview of previewsRef.current.values()) URL.revokeObjectURL(preview);
      previewsRef.current.clear();
      for (const f of filesRef.current) URL.revokeObjectURL(f.preview);
      filesRef.current = [];
    },
    [],
  );

  const fmt = (kind: FormatKind) => () => {
    const view = viewRef.current;
    if (view) applyFormat(view, kind);
  };

  return (
    <div className="editor" ref={rootRef}>
      <div className="cm-host" ref={hostRef} />
      {pendingCount > 0 && (
        <div className="editor-files">
          <span className="editor-files-hint muted small">
            已插入正文 · {pendingCount} 张待上传（单张最大 {MAX_IMAGE_BYTES / 1024 / 1024} MB，可在正文里删除）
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
          <button type="button" className="icon-btn" title="任务清单" aria-label="任务清单" onClick={fmt("task")}>
            <IconCheckSquare size={15} />
          </button>
          <button type="button" className="icon-btn" title="行内代码" aria-label="行内代码" onClick={fmt("code")}>
            <IconCode size={15} />
          </button>
        </div>
        <div className="editor-actions">
          {draftKey && !busy && (
            // 常驻占位：第一个字落盘时只把内容显出来，工具条按钮不会因此窜一下
            <span className={"hint editor-draft" + (draftSaved ? "" : " is-blank")}>
              已暂存草稿 ·{" "}
              <button type="button" className="link-btn" onClick={discardDraft}>
                清空
              </button>
            </span>
          )}
          <span className="hint">{MOD_SUBMIT_HINT}</span>
          {onCancel && (
            <button type="button" className="btn btn-ghost" onClick={onCancel}>
              取消
            </button>
          )}
          <button
            type="button"
            className="btn btn-primary"
            disabled={(!hasText && !allowEmpty && pendingCount === 0) || busy}
            onClick={() => submitRef.current()}
          >
            {busy && pendingCount > 0 ? "上传中…" : submitLabel}
          </button>
        </div>
      </div>
    </div>
  );
}
