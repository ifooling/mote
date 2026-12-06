import { useCallback, useEffect, useRef, useState } from "react";
import { api, type AttachmentItem, type AttachmentKind, type AttachmentLibraryPage as AttachmentLibraryData } from "../api";
import { navigate } from "../router";
import { IconFile, IconImage, IconMenu, IconMic, IconPaperclip } from "./Icons";
import { VoicePlayer, formatDuration } from "./VoicePlayer";

type KindFilter = AttachmentKind | "all";

const TABS: { key: KindFilter; label: string; icon: typeof IconImage }[] = [
  { key: "all", label: "全部", icon: IconPaperclip },
  { key: "image", label: "图片", icon: IconImage },
  { key: "voice", label: "语音", icon: IconMic },
  { key: "file", label: "文件", icon: IconFile },
];

const EMPTY_COUNTS: AttachmentLibraryData["counts"] = { all: 0, image: 0, voice: 0, file: 0 };

const pad = (n: number) => String(n).padStart(2, "0");

function dateLabel(ts: number): string {
  const d = new Date(ts);
  return `${d.getFullYear()}.${pad(d.getMonth() + 1)}.${pad(d.getDate())}`;
}

function formatBytes(size: number | null): string {
  if (!size) return "";
  if (size >= 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`;
  if (size >= 1024) return `${Math.round(size / 1024)} KB`;
  return `${size} B`;
}

function mimeLabel(mime: string | null): string {
  if (!mime) return "文件";
  const sub = mime.split("/")[1] ?? mime;
  return sub.split(";")[0].toUpperCase();
}

/** 跳回原文：Home 会读取 ?memo=<id>，把这条 memo 单独放在列表最上方 */
function openMemo(item: AttachmentItem) {
  navigate(`/?memo=${encodeURIComponent(item.memoId)}`);
}

interface Props {
  onMenu: () => void;
}

/** 附件库：/attachments。按创建时间倒序分页，图片 / 语音 / 文件都可跳回所属 memo */
export function AttachmentLibraryPage({ onMenu }: Props) {
  const [kind, setKind] = useState<KindFilter>("all");
  const [items, setItems] = useState<AttachmentItem[]>([]);
  const [counts, setCounts] = useState<NonNullable<AttachmentLibraryData["counts"]>>(EMPTY_COUNTS);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [zoom, setZoom] = useState<AttachmentItem | null>(null);
  const reqId = useRef(0);
  const sentinel = useRef<HTMLDivElement>(null);

  const load = useCallback(
    async (reset: boolean, from: string | null) => {
      const id = ++reqId.current;
      setLoading(true);
      setError(null);
      try {
        const r = await api.attachmentLibrary({ kind, cursor: reset ? null : from });
        if (id !== reqId.current) return;
        setItems((prev) => (reset ? r.attachments : [...prev, ...r.attachments]));
        if (r.counts) setCounts(r.counts);
        setCursor(r.nextCursor);
      } catch (e) {
        if (id === reqId.current) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (id === reqId.current) setLoading(false);
      }
    },
    [kind],
  );

  // 切换分类：清空后重新拉第一页
  useEffect(() => {
    setItems([]);
    setCursor(null);
    load(true, null);
  }, [load]);

  // 无限滚动
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !cursor || loading) return;
    const io = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting) load(false, cursor);
    });
    io.observe(el);
    return () => io.disconnect();
  }, [cursor, loading, load]);

  // 大图预览：Esc 关闭
  useEffect(() => {
    if (!zoom) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setZoom(null);
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, [zoom]);

  const tab = TABS.find((t) => t.key === kind) ?? TABS[0];
  const TabIcon = tab.icon;

  return (
    <>
      <div className="topbar">
        <button className="icon-btn menu-toggle" onClick={onMenu} aria-label="菜单">
          <IconMenu size={17} />
        </button>
        <div className="title">附件库</div>
        <span className="muted small">按时间倒序</span>
      </div>

      <div className="att-lib-toolbar">
        <div className="segmented segmented-sm att-lib-tabs" role="tablist" aria-label="附件分类">
          {TABS.map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.key}
                role="tab"
                aria-selected={kind === t.key}
                className={kind === t.key ? "on" : ""}
                onClick={() => setKind(t.key)}
              >
                <Icon size={13} />
                {t.label}
                <span className="att-lib-tab-count">{counts[t.key]}</span>
              </button>
            );
          })}
        </div>
        <span className="muted small att-lib-total">{counts.all} 个附件</span>
      </div>

      {error ? (
        <div className="form-error">{error}</div>
      ) : items.length === 0 && loading ? (
        <div className="empty muted small">加载中…</div>
      ) : items.length === 0 ? (
        <div className="placeholder-card">
          <div className="placeholder-icon">
            <TabIcon size={20} />
          </div>
          <h3>{kind === "all" ? "附件库还是空的" : `还没有${tab.label}附件`}</h3>
          <p className="muted">
            {kind === "all"
              ? "在编辑器里插入图片，或从微信收录图片 / 语音，附件会自动汇总到这里。"
              : "换一个分类看看，或回到笔记里添加附件。"}
          </p>
        </div>
      ) : (
        <>
          <div className="att-lib-grid">
            {items.map((item) => (
              <article key={item.id} className={`att-lib-card ${item.kind}`}>
                {item.kind === "image" ? (
                  item.hasFile ? (
                    <button
                      className="att-lib-media"
                      onClick={() => setZoom(item)}
                      aria-label={`查看大图${item.description ? "：" + item.description : ""}`}
                    >
                      <img
                        src={api.attachmentUrl(item.id)}
                        alt={item.description ?? "图片"}
                        title={item.description ?? undefined}
                        loading="lazy"
                        decoding="async"
                      />
                      <span className="att-lib-zoom">查看大图</span>
                    </button>
                  ) : (
                    <div className="att-lib-media missing">
                      <IconImage size={20} />
                      <span>图片原文件未保存</span>
                    </div>
                  )
                ) : item.kind === "voice" ? (
                  <div className="att-lib-media voice">
                    {item.hasFile ? (
                      <VoicePlayer id={item.id} durationMs={item.durationMs} />
                    ) : (
                      <>
                        <IconMic size={18} />
                        <span>语音原文件未保存</span>
                      </>
                    )}
                    {item.durationMs ? <span className="att-lib-duration">{formatDuration(item.durationMs)}</span> : null}
                  </div>
                ) : (
                  <div className="att-lib-media file">
                    <IconFile size={22} />
                    <span>{mimeLabel(item.mime)}</span>
                    {item.size ? <span className="muted small">{formatBytes(item.size)}</span> : null}
                  </div>
                )}

                <div className="att-lib-body">
                  <div className="att-lib-excerpt">{item.memoExcerpt || item.description || "（无正文）"}</div>
                  <div className="att-lib-foot">
                    <time dateTime={new Date(item.createdAt).toISOString()}>{dateLabel(item.createdAt)}</time>
                    {item.memoArchived && <span className="lens-chip lens-archive">已归档</span>}
                    <button className="att-lib-jump" onClick={() => openMemo(item)} title="跳回这条 memo">
                      跳回 memo →
                    </button>
                  </div>
                </div>
              </article>
            ))}
          </div>
          <div ref={sentinel} />
          {loading && <div className="empty muted small">加载中…</div>}
          {!loading && cursor && (
            <div className="att-lib-more">
              <button className="btn btn-ghost btn-sm" onClick={() => load(false, cursor)}>
                加载更多
              </button>
            </div>
          )}
        </>
      )}

      {zoom && (
        <div
          className="lightbox att-lib-lightbox"
          onClick={() => setZoom(null)}
          role="dialog"
          aria-modal="true"
          aria-label="附件预览"
        >
          <div className="att-lib-lightbox-inner" onClick={(e) => e.stopPropagation()}>
            <img src={api.attachmentUrl(zoom.id)} alt={zoom.description ?? "图片"} />
            <div className="att-lib-lightbox-bar">
              <span className="att-lib-lightbox-text" title={zoom.memoExcerpt}>
                {dateLabel(zoom.createdAt)} · {zoom.memoExcerpt || zoom.description || "无正文"}
              </span>
              <button className="btn btn-primary btn-sm" onClick={() => openMemo(zoom)}>
                查看 memo
              </button>
              <button className="btn btn-ghost btn-sm" onClick={() => setZoom(null)}>
                关闭
              </button>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
