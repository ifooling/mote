import { lazy, memo as reactMemo, Suspense, useEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import { api, type Attachment, type Memo, type MemoHit, type UploadImage } from "../api";
import { isAttachmentUrl } from "../../shared/attachments";
import { renderMarkdown, toggleTaskInMarkdown } from "../markdown";
import { navigate } from "../router";
import { clearDraftImages } from "../draft-images";
import { useCompactMode } from "../prefs";
import { toast } from "../toast";
import { useCollapsible } from "../useCollapsible";
import { useMermaidRef } from "../useMermaid";
import { confirmDialog } from "./ConfirmDialog";
import { Editor } from "./Editor";
import { IconCheckSquare, IconChevronDown, IconChevronRight, IconCode, IconImage, IconLink, IconMore, IconPin, IconX } from "./Icons";
import { LinkPreviews } from "./LinkPreview";
import { SourceIcon } from "./SourceIcon";
import { VoicePlayer } from "./VoicePlayer";

const ShareDialog = lazy(() => import("./ShareDialog").then((m) => ({ default: m.ShareDialog })));

interface Props {
  memo: MemoHit;
  /**
   * 是否允许按「长笔记折叠」偏好折叠正文。默认允许；单条定位这类"我就要看这一条"的场景传 false。
   * 偏好本身默认关闭，所以不传也还是全文。
   */
  collapsible?: boolean;
  /** 搜索词，用于高亮 */
  terms?: string[];
  /** 当前列表：active（默认）/ archived / trash。回收站里不能编辑 */
  state?: "active" | "archived" | "trash";
  onUpdate: (id: string, content: string, images?: UploadImage[]) => Promise<void>;
  /** 移到回收站（软删除） */
  onDelete: (id: string) => Promise<void>;
  onArchive: (id: string, archived: boolean) => Promise<void>;
  onRestore: (id: string) => Promise<void>;
  /** 彻底删除（仅回收站） */
  onPurge: (id: string) => Promise<void>;
  /** 删除单张图片附件（语音附件不提供删除） */
  onDeleteAttachment: (memoId: string, attachmentId: string) => Promise<void>;
  /** 用户手动改视图标记 */
  onLabel: (id: string, label: string, value: boolean) => Promise<void>;
  /** 切换公开 / 仅自己 */
  onVisibility: (id: string, visibility: "private" | "public") => Promise<void>;
  /** 现有标签，用于卡片编辑态 # 自动补全 */
  tagOptions?: string[];
  /** 置顶 / 取消置顶 */
  onPin: (id: string, pinned: boolean) => Promise<void>;
  /** 批量选择模式 */
  selectable?: boolean;
  selected?: boolean;
  onToggleSelect?: (id: string, shiftKey?: boolean) => void;
  /** 从单条卡片菜单直接进入多选并选中当前这条 */
  onStartBatch?: (id: string) => void;
}

const REVEAL_SECONDS = 30;

/** 遮挡后是否还剩可以搜索的文字 */
function hasSearchableText(masked: string) {
  return masked.replace(/•+/g, "").replace(/[\s:：=*+#\-]/g, "") !== "";
}

function formatTime(ts: number) {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export const MemoCard = reactMemo(function MemoCard({ memo, collapsible = true, terms = [], state = "active", tagOptions, onUpdate, onDelete, onArchive, onRestore, onPurge, onDeleteAttachment, onLabel, onVisibility, onPin, selectable, selected, onToggleSelect, onStartBatch }: Props) {
  const [editing, setEditing] = useState(false);
  const [editInitial, setEditInitial] = useState(memo.content);
  /** 进入编辑时光标落在正文的相对位置（0~1），按双击点算出来，避免光标被拖到文末引起页面滚动 */
  const [editCaret, setEditCaret] = useState(1);
  const [menu, setMenu] = useState(false);
  const [sharing, setSharing] = useState(false);
  /** 正文里的内联图片点开大图时存完整地址 */
  const [inlineZoom, setInlineZoom] = useState<string | null>(null);
  const [shareCount, setShareCount] = useState(memo.shareCount ?? 0);
  const menuRef = useRef<HTMLDivElement>(null);
  /** 隐私 memo 显示原文时的原文和剩余秒数 */
  const [raw, setRaw] = useState<string | null>(null);
  const [left, setLeft] = useState(0);
  const [title, setTitle] = useState("");
  /** 勾选任务框的 0ms 乐观内容（防抖 300ms 后合并提交） */
  const [optimistic, setOptimistic] = useState<string | null>(null);
  const optimisticRef = useRef<string | null>(null);
  const saveTimerRef = useRef<number | null>(null);
  const savingRef = useRef(false);
  const queuedRef = useRef<string | null>(null);
  const skipRawResetRef = useRef(false);
  const onUpdateRef = useRef(onUpdate);
  onUpdateRef.current = onUpdate;

  const canToggleTasks = state !== "trash" && (!memo.private || raw !== null);
  const props = memo.props;
  const shown = optimistic ?? raw ?? memo.content;
  const html = useMemo(
    () => renderMarkdown(shown, terms, { tags: memo.tags, interactiveTasks: canToggleTasks }),
    [shown, terms, memo.tags, canToggleTasks],
  );
  const mdRef = useMermaidRef<HTMLDivElement>(editing ? null : html);
  const cardRef = useRef<HTMLElement>(null);
  const compact = useCompactMode();
  const bodyId = `memo-body-${memo.id}`;
  // 搜索高亮时保持全文展开，避免命中词被藏在折叠区域里；单条定位同样始终给全文
  const { collapsed, expanded, showToggle, toggle: toggleExpand } = useCollapsible(
    mdRef,
    cardRef,
    collapsible && compact && !editing && terms.length === 0,
    html,
    memo.id,
  );

  useEffect(() => {
    if (skipRawResetRef.current) {
      skipRawResetRef.current = false;
      return;
    }
    setRaw(null);
  }, [memo.content]);
  useEffect(() => setShareCount(memo.shareCount ?? 0), [memo.shareCount]);
  useEffect(() => {
    if (raw === null) return;
    if (left <= 0) return setRaw(null);
    const t = setTimeout(() => setLeft((n) => n - 1), 1000);
    return () => clearTimeout(t);
  }, [raw, left]);

  async function flushTaskSave() {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const target = optimisticRef.current;
    if (target === null) return;
    if (savingRef.current) {
      queuedRef.current = target;
      return;
    }
    savingRef.current = true;
    try {
      if (memo.private) skipRawResetRef.current = true;
      await onUpdateRef.current(memo.id, target);
      if (memo.private) setRaw(target);
      if (optimisticRef.current === target && queuedRef.current === null) {
        optimisticRef.current = null;
        setOptimistic(null);
      }
    } catch (e) {
      // 保存失败时回滚到服务端状态并给出反馈
      skipRawResetRef.current = false;
      optimisticRef.current = null;
      queuedRef.current = null;
      setOptimistic(null);
      toast.error(e instanceof Error ? `任务保存失败：${e.message}` : "任务保存失败");
    } finally {
      savingRef.current = false;
      const next = queuedRef.current;
      queuedRef.current = null;
      if (next !== null && next !== target) {
        optimisticRef.current = next;
        void flushTaskSave();
      }
    }
  }

  // 组件卸载前若还有未提交的勾选，立即冲刷保存
  useEffect(
    () => () => {
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
        if (optimisticRef.current !== null) void flushTaskSave();
      }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [],
  );

  function handleTaskChange(e: Event) {
    const el = e.target;
    if (!(el instanceof HTMLInputElement) || el.type !== "checkbox" || el.dataset.taskIndex === undefined) return;
    if (!canToggleTasks) return;
    const idx = Number(el.dataset.taskIndex);
    const total = mdRef.current?.querySelectorAll('input[type="checkbox"][data-task-index]').length;
    const base = optimisticRef.current ?? raw ?? memo.content;
    const next = toggleTaskInMarkdown(base, idx, total);
    if (next === null) {
      // 源码与渲染数量不匹配时安全回退复选框视觉状态
      el.checked = !el.checked;
      return;
    }
    optimisticRef.current = next;
    setOptimistic(next);
    if (saveTimerRef.current !== null) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      saveTimerRef.current = null;
      void flushTaskSave();
    }, 300);
  }

  // React 的合成 onChange 不会捕获 dangerouslySetInnerHTML 内原生 input 的 change 事件，需直接监听原生事件
  const taskChangeRef = useRef<(e: Event) => void>(handleTaskChange);
  taskChangeRef.current = handleTaskChange;
  const hasShownText = Boolean(shown.trim());
  useEffect(() => {
    const el = mdRef.current;
    if (!el) return;
    const onNativeChange = (e: Event) => taskChangeRef.current(e);
    el.addEventListener("change", onNativeChange);
    return () => el.removeEventListener("change", onNativeChange);
  }, [editing, hasShownText, mdRef]);

  function handleMarkdownClick(e: ReactMouseEvent<HTMLDivElement>) {
    const el = e.target;
    if (!(el instanceof HTMLImageElement)) return;
    const src = el.getAttribute("src") ?? "";
    if (!isAttachmentUrl(src)) return;
    setInlineZoom(src);
  }

  function handleMarkdownDoubleClick(e: ReactMouseEvent<HTMLDivElement>) {
    if (state === "trash" || selectable) return;
    const el = e.target as HTMLElement;
    if (el instanceof HTMLInputElement && el.type === "checkbox") return;
    if (el.closest("button, .mermaid-actions")) return;
    // 双击位置在正文里的相对高度，用来把光标放到用户点的那一段附近，免得一进编辑就跳到开头或末尾
    const rect = e.currentTarget.getBoundingClientRect();
    const ratio = rect.height > 0 ? Math.min(1, Math.max(0, (e.clientY - rect.top) / rect.height)) : 1;
    void startEdit(ratio);
  }

  async function reveal() {
    try {
      const r = await api.rawMemo(memo.id);
      setRaw(r.content);
      setLeft(REVEAL_SECONDS);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "读取原文失败");
    }
  }

  /** 隐私 memo 编辑时用原文；若有未提交的勾选乐观态则以最新文本为准 */
  async function startEdit(caretRatio = 1) {
    if (state === "trash") return;
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    skipRawResetRef.current = false;
    try {
      const base = optimisticRef.current ?? (memo.private ? (raw ?? (await api.rawMemo(memo.id)).content) : memo.content);
      optimisticRef.current = null;
      setOptimistic(null);
      setEditCaret(caretRatio);
      setEditInitial(base);
      setEditing(true);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "读取原文失败");
    }
  }

  async function saveTitle() {
    const t = title.trim();
    if (!t) return;
    try {
      const original = (await api.rawMemo(memo.id)).content;
      const heading = /^#{1,6}\s+/.test(t) ? t : `# ${t}`;
      await onUpdate(memo.id, `${heading}\n${original}`);
      setTitle("");
      toast.success("已添加标题");
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "保存标题失败");
    }
  }

  useEffect(() => {
    if (!inlineZoom) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setInlineZoom(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [inlineZoom]);

  useEffect(() => {
    if (!menu) return;
    const close = (e: MouseEvent) => {
      if (!menuRef.current?.contains(e.target as Node)) setMenu(false);
    };
    document.addEventListener("mousedown", close);
    return () => document.removeEventListener("mousedown", close);
  }, [menu]);

  if (editing) {
    return (
      // 编辑态整张卡片都算「编辑器内部」：拦住 mousedown，
      // 免得点一下卡片留白就被 closeOnOutsideClick 当成点外面，直接退出编辑
      <div className="memo-card editing" onMouseDown={(e) => e.stopPropagation()}>
        {/* 保留时间行：编辑态少了这一行，正文会整体上跳约 32px，保存回来再跳一次 */}
        <header className="memo-head">
          <div className="memo-meta">
            <time title={memo.updatedAt !== memo.createdAt ? `编辑于 ${formatTime(memo.updatedAt)}` : undefined}>
              {formatTime(memo.createdAt)}
            </time>
            <SourceIcon source={memo.source} />
          </div>
        </header>
        <Editor
          initial={editInitial}
          draftKey={`mote:draft:edit:${memo.id}`}
          caretRatio={editCaret}
          allowEmpty={Boolean(memo.attachments?.length)}
          tagOptions={tagOptions}
          submitLabel="保存"
          autoFocus
          closeOnOutsideClick
          onCancel={() => {
            try {
              localStorage.removeItem(`mote:draft:edit:${memo.id}`);
            } catch {
              /* 忽略 */
            }
            void clearDraftImages(`mote:draft:edit:${memo.id}`);
            setEditing(false);
          }}
          onSubmit={async (content, images) => {
            await onUpdate(memo.id, content, images);
            setEditing(false);
          }}
        />
      </div>
    );
  }

  return (
    <>
    <article
      className={"memo-card" + (memo.pinnedAt ? " pinned" : "") + (selectable ? " selectable" : "") + (selected ? " selected" : "")}
      ref={cardRef}
      onClick={
        selectable
          ? (e) => {
              const el = e.target as HTMLElement;
              if (el.closest("button, a, input, .menu")) return;
              onToggleSelect?.(memo.id, e.shiftKey);
            }
          : undefined
      }
    >
      <header className="memo-head">
        <div className="memo-meta">
          {selectable && (
            <input
              type="checkbox"
              className="memo-select-check"
              checked={Boolean(selected)}
              aria-label="选择这条笔记"
              onClick={(e) => {
                e.stopPropagation();
                onToggleSelect?.(memo.id, e.shiftKey);
              }}
              onChange={() => {}}
            />
          )}
          <time title={memo.updatedAt !== memo.createdAt ? `编辑于 ${formatTime(memo.updatedAt)}` : undefined}>
            {formatTime(memo.createdAt)}
          </time>
          <SourceIcon source={memo.source} />
          {memo.pinnedAt && (
            <span className="lens-chip lens-pin" title={`置顶于 ${formatTime(memo.pinnedAt)}`}>
              <IconPin size={11} /> 置顶
            </span>
          )}
          {memo.visibility === "public" && (
            <span className="lens-chip lens-public" title={state === "archived" ? "已公开，但归档期间不出现在公开主页" : "出现在公开主页"}>
              公开
            </span>
          )}
          {shareCount > 0 && <span className="lens-chip lens-share" title="有分享链接">分享 {shareCount}</span>}
          {memo.private && <span className="lens-chip lens-private">隐私</span>}
          {memo.archivedAt && <span className="lens-chip lens-archive">已归档</span>}
          {memo.deletedAt && (
            <span className="lens-chip lens-trash" title={`彻底删除时间约 ${formatTime(memo.deletedAt + 30 * 86400_000)}`}>
              回收站
            </span>
          )}
          {memo.match?.keywordRank && <span className="hit-badge hit-keyword">关键词</span>}
          {memo.match?.semanticScore && (
            <span className="hit-badge hit-semantic" title="语义相似度（cosine）">语义 {memo.match.semanticScore.toFixed(2)}</span>
          )}
        </div>
        <div className="head-actions">
        {memo.private && (
          <button className="btn btn-ghost btn-sm" onClick={raw === null ? reveal : () => setRaw(null)}>
            {raw === null ? "显示原文" : `隐藏 · ${left}s`}
          </button>
        )}
        <div className="menu-wrap" ref={menuRef}>
          <button className="icon-btn" onClick={() => setMenu((v) => !v)} aria-label="更多">
            <IconMore size={15} />
          </button>
          {menu && (
            <div className="menu">
              {state === "trash" ? (
                <>
                  <button
                    onClick={async () => {
                      setMenu(false);
                      try {
                        await onRestore(memo.id);
                      } catch (e) {
                        toast.error(e instanceof Error ? e.message : String(e));
                      }
                    }}
                  >
                    {memo.archivedAt ? "恢复到归档" : "恢复"}
                  </button>
                  {onStartBatch && !selectable && (
                    <button
                      onClick={() => {
                        setMenu(false);
                        onStartBatch(memo.id);
                      }}
                    >
                      多选
                    </button>
                  )}
                  <button
                    className="danger"
                    onClick={async () => {
                      setMenu(false);
                      const ok = await confirmDialog({
                        title: "彻底删除这条笔记？",
                        message: "正文、图片和分享记录会立即删除，无法恢复。",
                        confirmLabel: "彻底删除",
                        danger: true,
                      });
                      if (ok) await onPurge(memo.id);
                    }}
                  >
                    彻底删除
                  </button>
                </>
              ) : (
                <>
                  {state !== "archived" && (
                    <button
                      onClick={async () => {
                        setMenu(false);
                        try {
                          await onPin(memo.id, !memo.pinnedAt);
                        } catch (e) {
                          toast.error(e instanceof Error ? e.message : String(e));
                        }
                      }}
                    >
                      {memo.pinnedAt ? "取消置顶" : "置顶"}
                    </button>
                  )}
                  <button
                    onClick={async () => {
                      setMenu(false);
                      try {
                        await onArchive(memo.id, state !== "archived");
                      } catch (e) {
                        toast.error(e instanceof Error ? e.message : String(e));
                      }
                    }}
                  >
                    {state === "archived" ? "取消归档" : "归档"}
                  </button>
                  <button
                    onClick={() => {
                      setMenu(false);
                      startEdit();
                    }}
                  >
                    编辑
                  </button>
                  {onStartBatch && !selectable && (
                    <button
                      onClick={() => {
                        setMenu(false);
                        onStartBatch(memo.id);
                      }}
                    >
                      多选
                    </button>
                  )}
                  <button
                    onClick={async () => {
                      setMenu(false);
                      try {
                        await navigator.clipboard.writeText(shown);
                        toast.success("已复制 Markdown");
                      } catch {
                        toast.error("复制失败，请手动选中复制");
                      }
                    }}
                  >
                    复制 Markdown
                  </button>
                  <button
                    disabled={memo.private}
                    title={memo.private ? "隐私笔记不能公开" : undefined}
                    onClick={async () => {
                      const next = memo.visibility === "public" ? "private" : "public";
                      setMenu(false);
                      if (next === "public") {
                        const ok = await confirmDialog({
                          title: "公开这条笔记？",
                          message: "公开后，任何人都能在公开主页看到这条笔记。",
                          confirmLabel: "确定公开",
                        });
                        if (!ok) return;
                      }
                      try {
                        await onVisibility(memo.id, next);
                      } catch (e) {
                        toast.error(e instanceof Error ? e.message : String(e));
                      }
                    }}
                  >
                    {memo.visibility === "public" ? "取消公开" : "公开笔记"}
                  </button>
                  {memo.visibility === "public" && state !== "archived" && (
                    <button
                      onClick={() => {
                        setMenu(false);
                        window.open(`/m/${memo.id}`, "_blank", "noopener,noreferrer");
                      }}
                    >
                      打开公开页
                    </button>
                  )}
                  <button
                    disabled={memo.private}
                    title={memo.private ? "隐私笔记不能分享" : undefined}
                    onClick={() => {
                      setMenu(false);
                      setSharing(true);
                    }}
                  >
                    分享…
                  </button>
                  <button
                    onClick={async () => {
                      setMenu(false);
                      try {
                        await onLabel(memo.id, "private", !memo.private);
                      } catch (e) {
                        toast.error(e instanceof Error ? e.message : String(e));
                      }
                    }}
                  >
                    {memo.private ? "取消隐私" : "标记为隐私"}
                  </button>
                  <button
                    className="danger"
                    onClick={async () => {
                      setMenu(false);
                      const ok = await confirmDialog({
                        title: "移到回收站？",
                        message: "笔记会在回收站保留 30 天，之后自动彻底删除；分享链接会立即失效。",
                        confirmLabel: "移到回收站",
                        danger: true,
                      });
                      if (ok) await onDelete(memo.id);
                    }}
                  >
                    移到回收站
                  </button>
                </>
              )}
            </div>
          )}
        </div>
        </div>
      </header>
      {shown.trim() && (
        <>
          {/* 折叠只是视觉裁剪，加 inert 让隐藏区里的链接和任务框退出 Tab 顺序与读屏树 */}
          <div
            className={"markdown-wrap" + (collapsed ? " collapsed" : "")}
            id={bodyId}
            inert={collapsed}
          >
            <div
              className="markdown"
              ref={mdRef}
              dangerouslySetInnerHTML={{ __html: html }}
              onClick={handleMarkdownClick}
              onDoubleClick={handleMarkdownDoubleClick}
            />
          </div>
          {showToggle && (
            <button
              type="button"
              className="collapse-toggle"
              onClick={toggleExpand}
              aria-expanded={expanded}
              aria-controls={bodyId}
            >
              {expanded ? "收起" : "展开全文"}
              <IconChevronDown size={13} className={"collapse-caret" + (expanded ? " open" : "")} />
            </button>
          )}
        </>
      )}
      {memo.private && raw === null && state !== "trash" && !hasSearchableText(memo.content) && (
        <form
          className="title-form"
          onSubmit={(e) => {
            e.preventDefault();
            saveTitle();
          }}
        >
          <input value={title} onChange={(e) => setTitle(e.target.value)} placeholder="添加标题，方便搜索" aria-label="标题" />
          <button className="btn btn-ghost btn-sm" disabled={!title.trim()}>保存</button>
        </form>
      )}
      <LinkPreviews content={shown} enabled={!memo.private && state !== "trash"} />
      {memo.attachments && memo.attachments.length > 0 && (
        <Attachments
          list={memo.attachments}
          onDelete={state === "trash" ? undefined : (attId) => onDeleteAttachment(memo.id, attId)}
        />
      )}
      {props && (props.has_link || props.has_code || props.has_task_list || props.has_inline_image) && (
        <div className="memo-props" aria-label="内容属性">
          {props.has_link && (
            <span className="prop-chip" title="包含链接"><IconLink size={11} /> 链接</span>
          )}
          {props.has_code && (
            <span className="prop-chip" title="包含代码"><IconCode size={11} /> 代码</span>
          )}
          {props.has_task_list && (
            <span className="prop-chip" title={props.has_incomplete_tasks ? "包含未完成任务" : "包含任务清单"}>
              <IconCheckSquare size={11} /> {props.has_incomplete_tasks ? "待办" : "任务"}
            </span>
          )}
          {props.has_inline_image && (
            <span className="prop-chip" title="包含图片"><IconImage size={11} /> 图片</span>
          )}
        </div>
      )}
      {!memo.private && state === "active" && <Related memoId={memo.id} />}
    </article>
    {sharing && (
      <Suspense fallback={null}>
        <ShareDialog memo={memo} onClose={() => setSharing(false)} onCountChange={setShareCount} />
      </Suspense>
    )}
    {inlineZoom && (
      <div className="lightbox" role="dialog" aria-modal="true" aria-label="图片预览" onClick={() => setInlineZoom(null)}>
        <button type="button" className="lightbox-close" aria-label="关闭预览" onClick={() => setInlineZoom(null)}>
          <IconX size={18} />
        </button>
        <img src={inlineZoom} alt="" onClick={(e) => e.stopPropagation()} />
      </div>
    )}
    </>
  );
});

/** 「相关笔记」：默认收起，点开时才查询，避免每张卡片都调用一次向量检索 */
function Related({ memoId }: { memoId: string }) {
  const [open, setOpen] = useState(false);
  const [list, setList] = useState<(Memo & { score: number })[] | null>(null);
  const [error, setError] = useState(false);

  async function toggle() {
    const next = !open;
    setOpen(next);
    if (next && list === null) {
      try {
        setList((await api.related(memoId)).memos);
      } catch {
        setError(true);
      }
    }
  }

  return (
    <div className="related">
      <button className="related-toggle" onClick={toggle}>
        <span className={"caret" + (open ? " open" : "")}><IconChevronRight size={13} /></span> 相关笔记{list ? ` · ${list.length}` : ""}
      </button>
      {open && (
        <div className="related-list">
          {error ? (
            <div className="muted small">加载失败</div>
          ) : list === null ? (
            <div className="muted small">查找中…</div>
          ) : list.length === 0 ? (
            <div className="muted small">没有找到相关的笔记（新写的 memo 需要几秒钟建立索引）</div>
          ) : (
            list.map((m) => (
              <button
                key={m.id}
                type="button"
                className="related-item"
                onClick={() => navigate(`/?memo=${encodeURIComponent(m.id)}`)}
              >
                <div className="related-meta muted small">
                  <span>{formatTime(m.createdAt).slice(0, 10)}</span>
                  <span className="sim-bar">
                    {m.score.toFixed(2)}
                    <span className="sim-track">
                      <span className="sim-fill" style={{ width: `${Math.max(8, Math.min(100, Math.round(m.score * 100)))}%` }} />
                    </span>
                  </span>
                </div>
                <div className="related-text">{m.content.length > 140 ? m.content.slice(0, 140) + "…" : m.content}</div>
              </button>
            ))
          )}
        </div>
      )}
    </div>
  );
}

function Attachments({ list, onDelete }: { list: Attachment[]; onDelete?: (id: string) => Promise<void> }) {
  const [zoom, setZoom] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const images = list.filter((a) => a.kind === "image");
  const voices = list.filter((a) => a.kind === "voice");

  useEffect(() => {
    if (!zoom) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setZoom(null);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoom]);

  async function remove(a: Attachment) {
    if (!onDelete) return;
    const ok = await confirmDialog({
      title: "删除这张图片？",
      message: "图片会从这条笔记里移除，R2 上的文件同时删除，无法恢复。",
      confirmLabel: "删除",
      danger: true,
    });
    if (!ok) return;
    setBusy(a.id);
    try {
      await onDelete(a.id);
      // 删除后大图预览可能还指向已删的图，先关掉
      setZoom(null);
    } catch (e) {
      toast.error(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  return (
    <div className="attachments">
      {images.length > 0 && (
        <div className={"att-images" + (images.length === 1 ? " single" : "")}>
          {images.map((a) =>
            a.hasFile ? (
              <div key={a.id} className="att-item">
                {/* AI 描述只用于无障碍朗读、悬停提示和搜索，不在卡片上显示 */}
                <button
                  className="att-thumb"
                  onClick={() => setZoom(a.id)}
                  aria-label={`查看大图${a.description ? "：" + a.description : ""}`}
                >
                  <img src={api.attachmentUrl(a.id)} alt={a.description ?? "图片"} title={a.description ?? undefined} loading="lazy" decoding="async" />
                </button>
                {onDelete && (
                  <button
                    type="button"
                    className="att-del"
                    disabled={busy === a.id}
                    title="删除这张图片"
                    aria-label="删除这张图片"
                    onClick={() => remove(a)}
                  >
                    <IconX size={11} />
                  </button>
                )}
              </div>
            ) : (
              <span key={a.id} className="att-missing muted small" title={a.description ?? undefined}>图片原文件未保存</span>
            ),
          )}
        </div>
      )}
      {voices.map((a) =>
        a.hasFile ? (
          <div key={a.id} className="att-voice">
            <VoicePlayer id={a.id} durationMs={a.durationMs} />
            {!a.description && <span className="muted small">没有转写文字</span>}
          </div>
        ) : (
          <span key={a.id} className="att-missing muted small">语音原文件未保存</span>
        ),
      )}
      {zoom && (
        <div className="lightbox" role="dialog" aria-modal="true" aria-label="图片预览" onClick={() => setZoom(null)}>
          <button type="button" className="lightbox-close" aria-label="关闭预览" onClick={() => setZoom(null)}>
            <IconX size={18} />
          </button>
          <img
            src={api.attachmentUrl(zoom)}
            alt={images.find((a) => a.id === zoom)?.description ?? ""}
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </div>
  );
}
