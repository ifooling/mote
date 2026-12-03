import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type LensCount, type Memo, type MemoHit, type MemoListState, type MonthStats, type SearchMode, type SearchSort, type SearchStats, type Stats, type TagCount, type UploadImage, type User } from "../api";
import { queryTerms } from "../../shared/segment";
import { Editor } from "./Editor";
import { MemoCard } from "./MemoCard";
import { Sidebar } from "./Sidebar";
import { ExportDialog } from "./ExportDialog";
import { useTheme } from "../theme";
import { navigate } from "../router";
import { InsightsPage } from "./Insights";
import { StatsPage } from "./Stats";
import { AttachmentLibraryPage } from "./AttachmentLibrary";
import { MonthGrid, defaultDayOfMonth, formatDayLabel, toDayKey, toMonthKey, weekdayName } from "./Calendar";
import { IconMenu, IconPaperclip, IconPin, IconSearch, IconX } from "./Icons";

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

export type HomeView = "memos" | "insights" | "calendar" | "stats" | "attachments";

export function Home({ user, path, view, onLogout }: { user: User; path: string; view: HomeView; onLogout: () => void }) {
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
  /** 日历当前月份的按天聚合；null = 还没加载 */
  const [monthStats, setMonthStats] = useState<MonthStats | null>(null);
  const [calendarMonth, setCalendarMonth] = useState(() => toMonthKey(new Date()));
  const [selectedDay, setSelectedDay] = useState(() => toDayKey(new Date()));
  const inCalendar = view === "calendar";
  const [exporting, setExporting] = useState(false);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  /** 从附件库跳转过来的 memo：单独放在列表最上方，避免它不在首屏时找不到 */
  const [focused, setFocused] = useState<Memo | null>(null);
  const [focusError, setFocusError] = useState<string | null>(null);
  const focusRef = useRef<HTMLDivElement>(null);
  const scrolledRef = useRef<string | null>(null);
  const { theme, toggle, palette, cyclePalette } = useTheme();
  const reqId = useRef(0);
  const monthReqId = useRef(0);
  const sentinel = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onHash = () => {
      // 点正文里的 #标签 / 切换筛选时，放弃附件库带过来的定位
      clearFocus();
      const nextTag = readTagFromHash();
      const nextLens = readLensFromHash();
      const nextState = readStateFromHash();
      setTag(nextTag);
      setLens(nextLens);
      setListState(nextState);
      // 日历 / 洞察页里点正文中的 #标签：回到全部笔记，并带上同样的筛选
      if (view !== "memos" && (nextTag || nextLens || nextState)) navigate("/" + location.hash);
    };
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, [view]);

  useEffect(() => {
    const t = setTimeout(() => setDebounced(query.trim()), 250);
    return () => clearTimeout(t);
  }, [query]);

  // 附件库跳转：?memo=<id> 时把目标 memo 取出来单独展示（可能在列表很后面，甚至已归档）
  useEffect(() => {
    const id = new URLSearchParams(location.search).get("memo");
    if (!id || view !== "memos") {
      setFocused(null);
      setFocusError(null);
      scrolledRef.current = null;
      return;
    }
    let alive = true;
    // 跳转链接本身不带 hash 时，清掉离开列表前的筛选，避免残留旧的标签 / 归档状态
    if (!location.hash) {
      setTag(null);
      setLens(null);
      setListState(null);
      setQuery("");
    }
    setFocusError(null);
    api.getMemo(id).then(
      (r) => {
        if (alive) setFocused(r.memo);
      },
      (e) => {
        if (!alive) return;
        setFocused(null);
        setFocusError(e instanceof Error ? e.message : String(e));
      },
    );
    return () => {
      alive = false;
    };
  }, [path, view]);

  // 只在第一次定位到某条 memo 时滚动，之后编辑 / 保存不重复跳动
  useEffect(() => {
    if (!focused) {
      scrolledRef.current = null;
      return;
    }
    if (scrolledRef.current === focused.id) return;
    scrolledRef.current = focused.id;
    const t = window.setTimeout(() => focusRef.current?.scrollIntoView({ behavior: "smooth", block: "center" }), 80);
    return () => window.clearTimeout(t);
  }, [focused]);

  const refreshMeta = useCallback(() => {
    api.tags().then((r) => setTags(r.tags));
    api.lenses().then((r) => setLenses(r.lenses), () => {});
    api.memoCounts().then(setMemoCounts, () => {});
    api.stats().then(setStats);
    api.listInsights().then((r) => setUnreadInsights(r.unread), () => {});
    api.aiSettings().then((r) => setAiWarn(r.needsModelUpdate), () => {});
  }, []);

  /** 日历本月的按天聚合：切月、增删归档后重取（只在日历页生效） */
  const refreshMonth = useCallback(() => {
    if (view !== "calendar") return;
    const id = ++monthReqId.current;
    api.stats(calendarMonth).then((r) => {
      if (id === monthReqId.current) setMonthStats(r.month ?? null);
    }, () => {});
  }, [view, calendarMonth]);

  useEffect(() => {
    refreshMonth();
  }, [refreshMonth]);

  // 切到日历页时先清空上一个视图的列表，避免当天标题下短暂显示全部笔记
  useEffect(() => {
    if (!inCalendar) return;
    setMemos([]);
    setCursor(null);
  }, [inCalendar]);

  const load = useCallback(
    async (reset: boolean, from: string | null) => {
      // 统计 / 附件 / 洞察页不加载 memo 时间线
      if (view !== "memos" && view !== "calendar") return;
      const id = ++reqId.current;
      setLoading(true);
      try {
        const r = await api.listMemos({
          q: inCalendar ? undefined : debounced,
          tag: inCalendar ? undefined : tag ?? undefined,
          lens: inCalendar ? undefined : lens ?? undefined,
          state: inCalendar ? undefined : listState ?? undefined,
          // 日历只看选中的那一天（按本地时区）
          day: inCalendar ? selectedDay : undefined,
          tz: inCalendar ? new Date().getTimezoneOffset() : undefined,
          cursor: reset ? null : from,
          ...(!listState && !inCalendar && debounced ? { mode, sort } : {}),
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
    [debounced, tag, lens, listState, mode, sort, inCalendar, selectedDay, view],
  );

  // ⌘K / Ctrl+K 聚焦搜索框
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        if (!searchRef.current) return;
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);

  const terms = useMemo(
    () => (!inCalendar && debounced ? [...queryTerms(debounced), ...debounced.split(/\s+/)] : []),
    [debounced, inCalendar],
  );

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

  function clearFocus() {
    setFocused(null);
    setFocusError(null);
    scrolledRef.current = null;
    const url = new URL(location.href);
    if (!url.searchParams.has("memo")) return;
    url.searchParams.delete("memo");
    history.replaceState(null, "", url.pathname + url.search + url.hash);
  }

  function selectTag(t: string | null) {
    setSidebarOpen(false);
    clearFocus();
    if (view !== "memos") navigate("/");
    if (t) location.hash = `tag=${encodeURIComponent(t)}`;
    else history.replaceState(null, "", location.pathname + location.search);
    setTag(t);
    setLens(null);
    setListState(null);
  }

  function selectLens(l: string) {
    setSidebarOpen(false);
    clearFocus();
    if (view !== "memos") navigate("/");
    location.hash = `lens=${encodeURIComponent(l)}`;
    setLens(l);
    setTag(null);
    setListState(null);
  }

  /** 归档 / 回收站；和标签、视图互斥 */
  function selectState(s: MemoListState | null) {
    setSidebarOpen(false);
    clearFocus();
    if (view !== "memos") navigate("/");
    if (s) location.hash = `state=${s}`;
    else history.replaceState(null, "", location.pathname + location.search);
    setListState(s);
    setTag(null);
    setLens(null);
  }

  /** 日历：点某天就只看那一天；点到相邻月份的日期时一起翻月 */
  function selectCalendarDay(day: string) {
    if (day === selectedDay && day.slice(0, 7) === calendarMonth) return;
    setMemos([]);
    setCursor(null);
    setSelectedDay(day);
    const month = day.slice(0, 7);
    if (month !== calendarMonth) {
      setMonthStats(null);
      setCalendarMonth(month);
    }
  }

  /** 上 / 下个月：默认落在本月今天，其他月份落在 1 号 */
  function changeCalendarMonth(month: string) {
    if (month === calendarMonth) return;
    setMemos([]);
    setCursor(null);
    setMonthStats(null);
    setCalendarMonth(month);
    setSelectedDay(defaultDayOfMonth(month));
  }

  const replaceMemo = useCallback((memo: Memo) => {
    setMemos((prev) => prev.map((m) => (m.id === memo.id ? { ...m, ...memo } : m)));
    setPinnedList((prev) => prev.map((m) => (m.id === memo.id ? { ...m, ...memo } : m)));
    setFocused((prev) => (prev && prev.id === memo.id ? memo : prev));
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
    if (inCalendar || debounced || tag || lens) return;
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
    if (focused?.id === id) clearFocus();
    refreshMeta();
    refreshMonth();
  }

  /** 归档 / 取消归档：当前列表的筛选条件已经不符，直接从列表移走 */
  async function setArchived(id: string, archived: boolean) {
    await api.archiveMemo(id, archived);
    setMemos((prev) => prev.filter((m) => m.id !== id));
    setPinnedList((prev) => prev.filter((m) => m.id !== id));
    if (focused?.id === id) clearFocus();
    refreshMeta();
    refreshMonth();
  }

  async function restore(id: string) {
    await api.restoreMemo(id);
    setMemos((prev) => prev.filter((m) => m.id !== id));
    if (focused?.id === id) clearFocus();
    refreshMeta();
    refreshMonth();
  }

  async function purge(id: string) {
    await api.purgeMemo(id);
    setMemos((prev) => prev.filter((m) => m.id !== id));
    if (focused?.id === id) clearFocus();
    refreshMeta();
    refreshMonth();
  }

  /** 删掉一张图片后，用服务端返回的最新 memo 覆盖卡片（附件列表和索引都已更新） */
  async function removeAttachment(id: string, attachmentId: string) {
    const { memo } = await api.deleteAttachment(attachmentId);
    if (memo) replaceMemo(memo);
  }

  // 当天标题旁的条数用月度聚合，翻页时不会变
  const dayCount =
    monthStats && monthStats.key === calendarMonth
      ? (monthStats.days.find((d) => d.day === selectedDay)?.count ?? 0)
      : memos.length;

  // 定位到某条 memo 时，如果它本来就在列表里，就不再重复渲染
  const listedMemos = focused ? memos.filter((m) => m.id !== focused.id) : memos;
  const listedPinned = focused ? pinned.filter((m) => m.id !== focused.id) : pinned;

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
      <main
        className={
          "main" +
          (view === "insights" ? " insights-main" : "") +
          (view === "stats" ? " stats-main" : "") +
          (view === "attachments" ? " attachments-main" : "")
        }
      >
        {view === "insights" ? (
          <InsightsPage path={path} onMenu={() => setSidebarOpen(true)} onUnreadChange={setUnreadInsights} />
        ) : view === "stats" ? (
          <StatsPage onMenu={() => setSidebarOpen(true)} />
        ) : view === "attachments" ? (
          <AttachmentLibraryPage onMenu={() => setSidebarOpen(true)} />
        ) : (
          <>
            <div className="topbar">
              <button className="icon-btn menu-toggle" onClick={() => setSidebarOpen(true)} aria-label="菜单">
                <IconMenu size={17} />
              </button>
              <div className="title">
                {inCalendar ? (
                  "日历"
                ) : listState ? (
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
              {!inCalendar && (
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
              )}
            </div>

            {inCalendar && (
              <MonthGrid
                month={calendarMonth}
                stats={monthStats && monthStats.key === calendarMonth ? monthStats : null}
                selected={selectedDay}
                onSelectDay={selectCalendarDay}
                onMonthChange={changeCalendarMonth}
              />
            )}

            {!listState && !inCalendar && query.trim() && (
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

            {!listState && !inCalendar && (
              <Editor
                key={tag ?? ""}
                initial={tag ? `#${tag} ` : ""}
                tagOptions={tags.map((t) => t.tag)}
                onSubmit={create}
              />
            )}

            {!inCalendar && focused && (
              <div className="memo-list focus-list" ref={focusRef}>
                <div className="pinned-label focus-label">
                  <IconPaperclip size={12} /> 从附件库跳转
                  <button className="link-btn" onClick={clearFocus}>
                    取消定位
                  </button>
                </div>
                <MemoCard
                  memo={focused}
                  terms={terms}
                  state={focused.archivedAt ? "archived" : "active"}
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
              </div>
            )}

            {!inCalendar && focusError && (
              <div className="focus-error muted small">
                {focusError === "不存在" ? "找不到这条 memo，可能已被删除。" : `加载失败：${focusError}`}
                <button className="link-btn" onClick={clearFocus}>
                  关闭
                </button>
              </div>
            )}

            {!listState && !inCalendar && listedPinned.length > 0 && (
              <div className="memo-list pinned-list">
                <div className="pinned-label">
                  <IconPin size={12} /> 置顶
                </div>
                {listedPinned.map((m) => (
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

            {inCalendar && (
              <div className="day-section">
                <div className="day-head">
                  <h3>
                    {formatDayLabel(selectedDay)}
                    <span className="weekday">{weekdayName(selectedDay)}</span>
                  </h3>
                  <span className="count">{dayCount} 条</span>
                </div>
              </div>
            )}

            <div className="memo-list">
              {listedMemos.map((m) => (
                <MemoCard
                  key={m.id}
                  memo={m}
                  terms={terms}
                  state={inCalendar || !listState ? "active" : listState}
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
              {!loading && listedMemos.length === 0 && listedPinned.length === 0 && !focused && (
                <div className="empty muted">
                  {inCalendar ? (
                    <>
                      这一天还没有 memo。
                      <button className="link-btn" onClick={() => navigate("/")}>
                        去写一条
                      </button>
                    </>
                  ) : listState === "archived"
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
