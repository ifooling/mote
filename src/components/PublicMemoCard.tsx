import { useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { api, type Attachment, type PublicMemo } from "../api";
import { isAttachmentUrl } from "../../shared/attachments";
import { renderMarkdown } from "../markdown";
import { useCompactMode } from "../prefs";
import { silkToWavUrl } from "../silk";
import { useCollapsible } from "../useCollapsible";
import { useMermaidRef } from "../useMermaid";
import { IconChevronDown } from "./Icons";
import { LinkPreviews } from "./LinkPreview";

function formatTime(ts: number) {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function duration(ms: number | null) {
  if (!ms) return "";
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}′${String(s % 60).padStart(2, "0")}″` : `${s}″`;
}

interface Props {
  memo: PublicMemo;
  /** 分享链接的正文附件需要带上分享 id，服务端据此校验解锁 Cookie */
  shareId?: string;
  showAuthor?: boolean;
  /** 时间是否作为单条公开页的永久链接 */
  permalink?: boolean;
  onTag?: (tag: string) => void;
}

/** 匿名公开页的只读 memo 卡片：不含编辑、隐私、视图、相关笔记等内部功能 */
export function PublicMemoCard({ memo, shareId, showAuthor = true, permalink = false, onTag }: Props) {
  const [zoom, setZoom] = useState<string | null>(null);
  /** 正文里的内联图片已经换成访客可用地址，点开时直接存这个地址 */
  const [inlineZoom, setInlineZoom] = useState<string | null>(null);
  const html = useMemo(
    () =>
      renderMarkdown(memo.content, [], {
        tags: memo.tags,
        attachmentUrl: (id) => api.publicAttachmentUrl(id, shareId),
      }),
    [memo.content, memo.tags, shareId],
  );
  const mdRef = useMermaidRef<HTMLDivElement>(html);
  const cardRef = useRef<HTMLElement>(null);
  const compact = useCompactMode();

  useEffect(() => {
    if (!zoom && !inlineZoom) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setZoom(null);
        setInlineZoom(null);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [zoom, inlineZoom]);
  const bodyId = `public-memo-body-${memo.id}`;
  // 仅公开列表页（permalink=true）跟随「长笔记折叠」偏好；单条详情页与分享页始终全文展示
  const { collapsed, expanded, showToggle, toggle: toggleExpand } = useCollapsible(
    mdRef,
    cardRef,
    permalink && compact,
    html,
    memo.id,
  );

  function handleClick(e: MouseEvent<HTMLDivElement>) {
    const el = e.target as HTMLElement;
    const img = el instanceof HTMLImageElement ? el : el.closest("img");
    if (img) {
      const src = img.getAttribute("src") ?? "";
      if (isAttachmentUrl(src)) {
        setInlineZoom(src);
        return;
      }
    }
    const link = el.closest("a.tag") as HTMLAnchorElement | null;
    const tag = link?.dataset.tag;
    if (!tag) return;
    e.preventDefault();
    if (onTag) onTag(tag);
    else location.href = `/explore#tag=${encodeURIComponent(tag)}`;
  }

  return (
    <article className="memo-card public-memo-card" ref={cardRef}>
      <header className="memo-head">
        <div className="memo-meta">
          {permalink ? (
            <a className="public-permalink" href={`/m/${memo.id}`}>
              {formatTime(memo.createdAt)}
            </a>
          ) : (
            <time>{formatTime(memo.createdAt)}</time>
          )}
          {showAuthor && <span className="public-author">{memo.authorName}</span>}
          {memo.updatedAt !== memo.createdAt && <span className="muted small">编辑过</span>}
        </div>
      </header>
      {memo.content.trim() && (
        <>
          {/* 折叠只是视觉裁剪，加 inert 让隐藏区里的链接退出 Tab 顺序与读屏树 */}
          <div
            className={"markdown-wrap" + (collapsed ? " collapsed" : "")}
            id={bodyId}
            inert={collapsed}
          >
            <div
              className="markdown"
              ref={mdRef}
              onClick={handleClick}
              dangerouslySetInnerHTML={{ __html: html }}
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
      <LinkPreviews content={memo.content} mode="public" shareId={shareId} />
      {memo.attachments.length > 0 && (
        <PublicAttachments list={memo.attachments} shareId={shareId} zoom={zoom} setZoom={setZoom} />
      )}
      {inlineZoom && (
        <div className="lightbox" role="dialog" aria-modal="true" aria-label="图片预览" onClick={() => setInlineZoom(null)}>
          <img src={inlineZoom} alt="" />
        </div>
      )}
    </article>
  );
}

function PublicAttachments({
  list,
  shareId,
  zoom,
  setZoom,
}: {
  list: Attachment[];
  shareId?: string;
  zoom: string | null;
  setZoom: (id: string | null) => void;
}) {
  const images = list.filter((a) => a.kind === "image");
  const voices = list.filter((a) => a.kind === "voice");
  return (
    <div className="attachments">
      {images.length > 0 && (
        <div className={"att-images" + (images.length === 1 ? " single" : "")}>
          {images.map((a) =>
            a.hasFile ? (
              <button
                key={a.id}
                className="att-thumb"
                onClick={() => setZoom(a.id)}
                aria-label={`查看大图${a.description ? "：" + a.description : ""}`}
              >
                <img
                  src={api.publicAttachmentUrl(a.id, shareId)}
                  alt={a.description ?? "图片"}
                  title={a.description ?? undefined}
                  loading="lazy"
                  decoding="async"
                />
              </button>
            ) : (
              <span key={a.id} className="att-missing muted small" title={a.description ?? undefined}>
                图片原文件未保存
              </span>
            ),
          )}
        </div>
      )}
      {voices.map((a) =>
        a.hasFile ? (
          <div key={a.id} className="att-voice">
            <PublicVoicePlayer id={a.id} shareId={shareId} durationMs={a.durationMs} />
            {!a.description && <span className="muted small">没有转写文字</span>}
          </div>
        ) : (
          <span key={a.id} className="att-missing muted small">
            语音原文件未保存
          </span>
        ),
      )}
      {zoom && (
        <div className="lightbox" role="dialog" aria-modal="true" aria-label="图片预览" onClick={() => setZoom(null)}>
          <button type="button" className="lightbox-close" aria-label="关闭预览" onClick={() => setZoom(null)}>
            ×
          </button>
          <img
            src={api.publicAttachmentUrl(zoom, shareId)}
            alt={images.find((a) => a.id === zoom)?.description ?? ""}
            onClick={(e) => e.stopPropagation()}
          />
        </div>
      )}
    </div>
  );
}

function PublicVoicePlayer({
  id,
  shareId,
  durationMs,
}: {
  id: string;
  shareId?: string;
  durationMs: number | null;
}) {
  const [src, setSrc] = useState<string | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  if (src) return <audio controls autoPlay src={src} />;
  const label = duration(durationMs);
  return (
    <button
      className="att-voice-play"
      disabled={state === "loading"}
      aria-label={`播放语音${label ? "，" + label : ""}`}
      onClick={async () => {
        setState("loading");
        try {
          setSrc(await silkToWavUrl(api.publicAttachmentUrl(id, shareId, true)));
        } catch (e) {
          console.error(e);
          setState("error");
        }
      }}
    >
      <span className="att-voice-dot" aria-hidden="true">
        <svg width="9" height="9" viewBox="0 0 10 10">
          <path d="M2.5 1.5l6 3.5-6 3.5z" fill="currentColor" />
        </svg>
      </span>
      <span className="att-voice-wave" aria-hidden="true" />
      <span className="att-voice-time">
        {state === "error" ? "解码失败" : state === "loading" ? "加载中" : label || "播放"}
      </span>
    </button>
  );
}
