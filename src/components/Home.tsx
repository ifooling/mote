import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type LensCount, type Memo, type MemoHit, type MemoListState, type SearchMode, type SearchSort, type SearchStats, type Stats, type TagCount, type UploadImage, type User } from "../api";
import { queryTerms } from "../../shared/segment";
import { Editor } from "./Editor";
import { MemoCard } from "./MemoCard";
import { Sidebar } from "./Sidebar";
import { ExportDialog } from "./ExportDialog";
import { useTheme } from "../theme";
import { navigate } from "../router";
import { InsightsPage } from "./Insights";
import { IconMenu, IconPin, IconSearch, IconX } from "./Icons";

/** 当前标签筛选保存在 URL hash（#tag=xxx），这样 memo 内的标签链接可以直接跳转 */
function readTagFromHash(): string | null {
  const m = location.hash.match(/^#tag=(.+)$/);
  return m ? decodeURIComponent(m[1]) : null;
}

/** 视图筛选：#lens=private */
function readLensFromHash(): string | null {
  const m = location.hash.match(/^#lens=(.+)$/);
  return m ? decodeURIComponent(m[1]) : null;
}

/** 归档 / 回收站：#state=archived | #state=trash */
function readStateFromHash(): MemoListState | null {
  const m = location.hash.match(/^#state=(archived|trash)$/);
  return m ? (m[1] as MemoListState) : null;
}

const IS_APPLE = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
const SEARCH_KBD = IS_APPLE ? "⌘K" : "Ctrl+K";

export function Home({ user, path, view, onLogout }: { user: User; path: string; view: "memos" | "insights"; onLogout: () => void }) {
  const [unreadInsights, setUnreadInsights] = useState(0);
  const [aiWarn, setAiWarn] = useState(false);
  const [memos, setMemos] = useState<MemoHit[]>([]);
  /** 置顶区：只有「全部笔记」首屏返回（后端已从时间线里排除，不会重复） */
  const [pinned, setPinnedList] = useState<MemoHit[]>([]);
  const [mode, setMode] = useState<SearchMode>("hybrid");
  const [sort, setSort] = useState<SearchSort>("relevance");
  const [searchStats, setSearchStats] = useState<SearchStats | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [tag, setTag] = useState<string | null>(readTagFromHash);
  const [lens, setLens] = useState<string | null>(readLensFromHash);
  const [listState, setListState] = useState<MemoListState | null>(readStateFromHash);
  const [memoCounts, setMemoCounts] = useState<{ archived: number; trash: number } | null>(null);
  const [lenses, setLenses] = useState<LensCount[]>([]);
  const [query, setQuery] = useState("");
  const [debounced, setDebounced] = useState("");
  const [tags, setTags] = useState<TagCount[]>([]);
  const [stats, setStats] = useState<Stats | null>(null);
  const [exporting, setExporting] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  const { theme, toggle, palette, cyclePalette } = useTheme();
  const reqId = useRef(0);
  const sentinel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onHash = () => {
      setTag(readTagFromHash());
      setLens(readLensFromHash());
      setListState(readStateFromHash());
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);

  const refreshMeta = useCallback(() => {
    api.tags().then((r) => setTags(r.tags));
    api.lenses().then((r) => setLenses(r.lenses), () => {});
    api.memoCounts().then(setMemoCounts, () => {});
    api.stats().then(setStats);
    api.listInsights().then((r) => setUnreadInsights(r.unread), () => {});
    api.aiSettings().then((r) => setAiWarn(r.needsModelUpdate), () => {});
  }, []);

  const load = useCallback(
    async (reset: boolean, from: string | null) => {
      const id = ++reqId.current;
      setLoading(true);
      try {
        const r = await api.listMemos({
          q: debounced,
          tag: tag ?? undefined,
          lens: lens ?? undefined,
          state: listState ?? undefined,
          cursor: reset ? null : from,
          ...(!listState && debounced ? { mode, sort } : {}),
        });
        if (id !== reqId.current) return;
        setMemos((prev) => (reset ? r.memos : [...prev, ...r.memos]));
        if (reset) setPinnedList(r.pinned ?? []);
        setCursor(r.nextCursor);
        setSearchStats(r.stats ?? null);
      } finally {
        if (id === reqId.current) setLoading(false);
      }
    },
    [debounced, tag, lens, listState, mode, sort],
  );

  // ⌘K / Ctrl+K 聚焦搜索框
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);

  const terms = useMemo(() => (debounced ? [...queryTerms(debounced), ...debounced.split(/\s+/)] : []), [debounced]);

  useEffect(() => {
    load(true, null);
  }, [load]);

  useEffect(refreshMeta, [refreshMeta]);

  // 无限滚动
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !cursor) return;
    const io = new IntersectionObserver((entries) => {
      if (entries[0].isIntersecting && !loading) load(false, cursor);
    });
    io.observe(el);
    return () => io.disconnect();
  }, [cursor, loading, load]);

  function selectTag(t: string | null) {
    setSidebarOpen(false);
    if (view !== "memos") navigate("/");
    if (t) location.hash = `tag=${encodeURIComponent(t)}`;
    else history.replaceState(null, "", location.pathname + location.search);
    setTag(t);
    setLens(null);
    setListState(null);
  }

  function selectLens(l: string) {
    setSidebarOpen(false);
    if (view !== "memos") navigate("/");
    location.hash = `lens=${encodeURIComponent(l)}`;
    setLens(l);
    setTag(null);
    setListState(null);
  }

  /** 归档 / 回收站；和标签、视图互斥 */
  function selectState(s: MemoListState | null) {
    setSidebarOpen(false);
    if (view !== "memos") navigate("/");
    if (s) location.hash = `state=${s}`;
    else history.replaceState(null, "", location.pathname + location.search);
    setListState(s);
    setTag(null);
    setLens(null);
  }

  const replaceMemo = useCallback((memo: Memo) => {
    setMemos((prev) => prev.map((m) => (m.id === memo.id ? { ...m, ...memo } : m)));
    setPinnedList((prev) => prev.map((m) => (m.id === memo.id ? { ...m, ...memo } : m)));
  }, []);

  async function setLabel(id: string, label: string, value: boolean) {
    const { memo } = await api.setLabel(id, label, value);
    replaceMemo(memo);
    api.lenses().then((r) => setLenses(r.lenses), () => {});
  }

  async function setVisibility(id: string, visibility: "private" | "public") {
    const { memo } = await api.setVisibility(id, visibility);
    replaceMemo(memo);
  }

  /** 置顶 / 取消置顶：只有在「全部笔记」时间线上才在置顶区与时间线之间搬动 */
  async function togglePin(id: string, next: boolean) {
    const { memo } = await api.setPinned(id, next);
    replaceMemo(memo);
    if (debounced || tag || lens) return;
    if (next) {
      setPinnedList((prev) => (prev.some((m) => m.id === id) ? prev : [memo, ...prev]));
      setMemos((prev) => prev.filter((m) => m.id !== id));
    } else {
      setPinnedList((prev) => prev.filter((m) => m.id !== id));
      // 取消置顶后条目要回到按时间该在的位置，重新拉首屏最稳
      await load(true, null);
    }
  }

  async function create(content: string, images: UploadImage[]) {
    const { memo } = await api.createMemo(content, images);
    // 新 memo 若不符合当前筛选，则重新加载；否则直接插入顶部
    if (debounced || tag || lens) load(true, null);
    else setMemos((prev) => [memo, ...prev]);
    refreshMeta();
  }

  async function update(id: string, content: string, images: UploadImage[] = []) {
    const { memo } = await api.updateMemo(id, content, images);
    replaceMemo(memo);
    refreshMeta();
  }

  async function remove(id: string) {
    await api.deleteMemo(id);
    setMemos((prev) => prev.filter((m) => m.id !== id));
    setPinnedList((prev) => prev.filter((m) => m.id !== id));
    refreshMeta();
  }

  /** 归档 / 取消归档：当前列表的筛选条件已经不符，直接从列表移走 */
  async function setArchived(id: string, archived: boolean) {
    await api.archiveMemo(id, archived);
    setMemos((prev) => prev.filter((m) => m.id !== id));
    setPinnedList((prev) => prev.filter((m) => m.id !== id));
    refreshMeta();
  }

  async function restore(id: string) {
    await api.restoreMemo(id);
    setMemos((prev) => prev.filter((m) => m.id !== id));
    refreshMeta();
  }

  async function purge(id: string) {
    await api.purgeMemo(id);
    setMemos((prev) => prev.filter((m) => m.id !== id));
    refreshMeta();
  }

  /** 删掉一张图片后，用服务端返回的最新 memo 覆盖卡片（附件列表和索引都已更新） */
  async function removeAttachment(id: string, attachmentId: string) {
    const { memo } = await api.deleteAttachment(attachmentId);
    if (memo) replaceMemo(memo);
  }

  return (
    <div className={"layout" + (sidebarOpen ? " sidebar-open" : "")}>
      <div className="sidebar-scrim" onClick={() => setSidebarOpen(false)} />
      <Sidebar
        user={user}
        stats={stats}
        tags={tags}
        lenses={lenses}
        activeTag={view === "memos" ? tag : undefined}
        activeLens={view === "memos" ? lens : null}
        onSelectLens={selectLens}
        state={view === "memos" ? listState : null}
        onSelectState={selectState}
        memoCounts={memoCounts}
        view={view}
        unreadInsights={unreadInsights}
        aiWarn={aiWarn}
        onSelectTag={selectTag}
        onExport={() => setExporting(true)}
        onLogout={onLogout}
        theme={theme}
        onToggleTheme={toggle}
        palette={palette}
        onCyclePalette={cyclePalette}
      />
      <main className={"main" + (view === "insights" ? " insights-main" : "")}>
        {view === "insights" ? (
          <InsightsPage path={path} onMenu={() => setSidebarOpen(true)} onUnreadChange={setUnreadInsights} />
        ) : (
          <>
            <div className="topbar">
              <button className="icon-btn menu-toggle" onClick={() => setSidebarOpen(true)} aria-label="菜单">
                <IconMenu size={17} />
              </button>
              <div className="title">
                {listState ? (
                  <span className="topbar-chip">
                    {listState === "archived" ? "归档" : "回收站"}
                    <button className="chip-clear" onClick={() => selectState(null)} title="返回全部笔记" aria-label="返回全部笔记">
                      <IconX size={13} />
                    </button>
                  </span>
                ) : lens ? (
                  <span className="topbar-chip">
                    {lenses.find((l) => l.key === lens)?.name ?? lens}
                    <button className="chip-clear" onClick={() => selectTag(null)} title="清除筛选" aria-label="清除筛选">
                      <IconX size={13} />
                    </button>
                  </span>
                ) : tag ? (
                  <span className="topbar-chip">
                    <span className="hash">#</span>
                    {tag}
                    <button className="chip-clear" onClick={() => selectTag(null)} title="清除筛选" aria-label="清除筛选">
                      <IconX size={13} />
                    </button>
                  </span>
                ) : (
                  "全部笔记"
                )}
              </div>
              <div className="search">
                <span className="search-icon"><IconSearch size={14} /></span>
                <input
                  ref={searchRef}
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  onKeyDown={(e) => e.key === "Escape" && (setQuery(""), e.currentTarget.blur())}
                  placeholder="搜索 memo…"
                />
                {query ? (
                  <button className="chip-clear" onClick={() => setQuery("")} aria-label="清除搜索">
                    <IconX size={13} />
                  </button>
                ) : (
                  <kbd className="kbd">{SEARCH_KBD}</kbd>
                )}
              </div>
            </div>

            {!listState && query.trim() && (
              <div className="search-bar">
                <div className="segmented segmented-sm">
                  {(
                    [
                      ["hybrid", "混合"],
                      ["keyword", "关键词"],
                      ["semantic", "语义"],
                    ] as const
                  ).map(([m, label]) => (
                    <button key={m} className={mode === m ? "on" : ""} onClick={() => setMode(m)}>{label}</button>
                  ))}
                </div>
                <div className="search-summary muted small">
                  {searchStats && debounced ? (
                    <>
                      找到 {searchStats.total} 条
                      {mode !== "semantic" && <> · 关键词 {searchStats.keyword}</>}
                      {mode !== "keyword" && <> · 语义 {searchStats.semantic}</>}
                    </>
                  ) : (
                    "搜索中…"
                  )}
                </div>
                <div className="sort-toggle">
                  <button className={sort === "relevance" ? "on" : ""} onClick={() => setSort("relevance")}>相关度</button>
                  <button className={sort === "time" ? "on" : ""} onClick={() => setSort("time")}>时间</button>
                </div>
              </div>
            )}

            {!listState && (
              <Editor
                key={tag ?? ""}
                initial={tag ? `#${tag} ` : ""}
                tagOptions={tags.map((t) => t.tag)}
                onSubmit={create}
              />
            )}

            {!listState && pinned.length > 0 && (
              <div className="memo-list pinned-list">
                <div className="pinned-label">
                  <IconPin size={12} /> 置顶
                </div>
                {pinned.map((m) => (
                  <MemoCard
                    key={m.id}
                    memo={m}
                    terms={terms}
                    state="active"
                    onUpdate={update}
                    onDelete={remove}
                    onArchive={setArchived}
                    onRestore={restore}
                    onPurge={purge}
                    onDeleteAttachment={removeAttachment}
                    onLabel={setLabel}
                    onVisibility={setVisibility}
                    onPin={togglePin}
                  />
                ))}
              </div>
            )}

            <div className="memo-list">
              {memos.map((m) => (
                <MemoCard
                  key={m.id}
                  memo={m}
                  terms={terms}
                  state={listState ?? "active"}
                  onUpdate={update}
                  onDelete={remove}
                  onArchive={setArchived}
                  onRestore={restore}
                  onPurge={purge}
                  onDeleteAttachment={removeAttachment}
                  onLabel={setLabel}
                  onVisibility={setVisibility}
                  onPin={togglePin}
                />
              ))}
              {!loading && memos.length === 0 && pinned.length === 0 && (
                <div className="empty muted">
                  {listState === "archived"
                    ? "归档区是空的。在笔记菜单里选择「归档」即可收进来。"
                    : listState === "trash"
                      ? "回收站是空的。删除的笔记会在这里保留 30 天。"
                      : debounced || tag || lens
                        ? "没有匹配的 memo"
                        : "还没有 memo，写下第一条吧"}
                </div>
              )}
              <div ref={sentinel} />
              {loading && <div className="empty muted small">加载中…</div>}
            </div>
          </>
        )}
      </main>
      {exporting && <ExportDialog tags={tags} defaultTag={tag} onClose={() => setExporting(false)} />}
    </div>
  );
}
