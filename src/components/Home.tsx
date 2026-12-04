import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, ApiError, type ListSort, type Memo, type MemoFilter, type MemoHit, type MemoListState, type MemoView, type MemoViewSort, type MonthStats, type SearchMode, type SearchSort, type SearchStats, type Stats, type TagCount, type UploadImage, type User } from "../api";
import { queryTerms } from "../../shared/segment";
import { mergeFilters, normalizeFilter, parseSearchQuery, SEARCH_SYNTAX_HINTS } from "../../shared/search-query";
import { combineFilterNodes, filterStateToNode, hasPrivateCondition } from "../../shared/filter";
import { Editor } from "./Editor";
import { ListDisplayMenu, type ListSortMode } from "./ListDisplayMenu";
import { MemoCard } from "./MemoCard";
import { Sidebar } from "./Sidebar";
import { ExportDialog } from "./ExportDialog";
import { CommandPalette } from "./CommandPalette";
import { ViewIcon } from "./ViewIcon";
import { ViewDialog } from "./ViewDialog";
import { useTheme } from "../theme";
import { navigate } from "../router";
import { InsightsPage } from "./Insights";
import { StatsPage } from "./Stats";
import { AttachmentLibraryPage } from "./AttachmentLibrary";
import { ViewsPage } from "./ViewsPage";
import { MonthGrid, defaultDayOfMonth, formatDayLabel, toDayKey, toMonthKey, weekdayName } from "./Calendar";
import { IconMenu, IconPaperclip, IconPin, IconPlus, IconSearch, IconX } from "./Icons";

/** 筛选条件放在 hash 的查询串里，视图 / 标签可以同时存在 */
function readHashParam(key: string): string | null {
  return new URLSearchParams(location.hash.replace(/^#/, "")).get(key) || null;
}

/** 当前标签筛选保存在 URL hash（#tag=xxx），这样 memo 内的标签链接可以直接跳转 */
const readTagFromHash = () => readHashParam("tag");
/** 旧链接：#lens=private 映射到内置隐私视图 */
const LEGACY_LENS_VIEW = "builtin-private";
/** 归档 / 回收站：#state=archived | #state=trash */
function readStateFromHash(): MemoListState | null {
  const state = readHashParam("state");
  return state === "archived" || state === "trash" ? state : null;
}
/** 保存视图：#view=<id>；旧 #lens=private 当作内置视图 */
function readViewFromHash(): string | null {
  const view = readHashParam("view");
  if (view) return view;
  return readHashParam("lens") === "private" ? LEGACY_LENS_VIEW : null;
}
/** 列表排序覆盖：#sort=...；不写则跟随当前视图的默认排序 */
function readSortFromHash(): ListSort | null {
  const sort = readHashParam("sort");
  return sort === "newest" || sort === "oldest" || sort === "updated" ? sort : null;
}

const IS_APPLE = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
const SEARCH_KBD = IS_APPLE ? "⌘K" : "Ctrl+K";

export type HomeView = "memos" | "insights" | "calendar" | "stats" | "attachments" | "views";

type ViewDialogState =
  | { mode: "create"; filter: MemoFilter }
  | { mode: "rename"; view: MemoView };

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
  const [listState, setListState] = useState<MemoListState | null>(readStateFromHash);
  const [memoCounts, setMemoCounts] = useState<{ archived: number; trash: number } | null>(null);
  const [views, setViews] = useState<MemoView[]>([]);
  const [selectedView, setSelectedView] = useState<string | null>(readViewFromHash);
  const [viewDialog, setViewDialog] = useState<ViewDialogState | null>(null);
  const [paletteOpen, setPaletteOpen] = useState(false);
  /** 递增后让 Editor 把焦点移回编辑器（命令面板「新建笔记」） */
  const [composeFocus, setComposeFocus] = useState(0);
  const [searchFocused, setSearchFocused] = useState(false);
  /** 列表排序覆盖；null = 使用当前视图的默认排序 */
  const [orderBy, setOrderBy] = useState<ListSort | null>(readSortFromHash);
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
      const nextState = readStateFromHash();
      const nextView = readViewFromHash();
      setTag(nextTag);
      setListState(nextState);
      setSelectedView(nextView);
      setOrderBy(readSortFromHash());
      // 日历 / 洞察页里点正文中的 #标签：回到全部笔记，并带上同样的筛选
      if (view !== "memos" && (nextTag || nextState || nextView)) navigate("/" + location.hash);
    };
    window.addEventListener("hashchange", onHash);
    // navigate() 用 pushState + popstate；路径离开笔记页时也要把筛选状态同步回来
    window.addEventListener("popstate", onHash);
    return () => {
      window.removeEventListener("hashchange", onHash);
      window.removeEventListener("popstate", onHash);
    };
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
      setListState(null);
      setSelectedView(null);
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

  const refreshViews = useCallback(
    () => api.views().then((r) => setViews(r.views), () => {}),
    [],
  );

  const refreshMeta = useCallback(() => {
    api.tags().then((r) => setTags(r.tags));
    refreshViews();
    api.memoCounts().then(setMemoCounts, () => {});
    api.stats().then(setStats);
    api.listInsights().then((r) => setUnreadInsights(r.unread), () => {});
    api.aiSettings().then((r) => setAiWarn(r.needsModelUpdate), () => {});
  }, [refreshViews]);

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

  const activeView = selectedView ? views.find((v) => v.id === selectedView) : undefined;
  const viewSort = activeView?.sort;
  /** 当前列表 / 视图的默认排序；未显式覆盖时按此排序，也在菜单里标出「默认」 */
  const defaultSort: ListSort = viewSort === "oldest" || viewSort === "updated" ? viewSort : "newest";
  const effectiveSort: ListSort = orderBy ?? defaultSort;
  const activeViewIsPrivate = hasPrivateCondition(activeView?.filter.root);
  const parsedQuery = useMemo(() => parseSearchQuery(debounced), [debounced]);
  /** 只有语法 token（tag: / has:）时走普通列表，不显示检索模式开关 */
  const searchHasText = parsedQuery.text.trim() !== "";
  /** 自由文本混合检索激活时，由搜索条的「相关度 / 时间」主导排序，不被列表 order_by 劫持 */
  const hybridSearch = !inCalendar && !listState && searchHasText && !activeViewIsPrivate;
  const listSortMode: ListSortMode = listState === "trash" ? "disabled" : hybridSearch ? "search" : "enabled";
  const terms = useMemo(() => {
    // 只高亮搜索框里的自由文本；视图是持久筛选，不参与正文高亮
    const text = parsedQuery.text.trim();
    return !inCalendar && text ? [...queryTerms(text), ...text.split(/\s+/)] : [];
  }, [parsedQuery, inCalendar]);
  const tagNames = useMemo(() => tags.map((t) => t.tag), [tags]);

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
          view: inCalendar ? undefined : selectedView ?? undefined,
          order_by: inCalendar || hybridSearch || listState === "trash" ? undefined : orderBy ?? undefined,
          state: inCalendar ? undefined : listState ?? undefined,
          // 日历只看选中的那一天（按本地时区）
          day: inCalendar ? selectedDay : undefined,
          tz: new Date().getTimezoneOffset(),
          cursor: reset ? null : from,
          ...(!listState && !inCalendar && debounced ? { mode, sort } : {}),
        });
        if (id !== reqId.current) return;
        setMemos((prev) => (reset ? r.memos : [...prev, ...r.memos]));
        if (reset) setPinnedList(r.pinned ?? []);
        setCursor(r.nextCursor);
        setSearchStats(r.stats ?? null);
      } catch (e) {
        // 视图在别的标签页被删掉时，URL 里的旧 id 会 404：回到全部笔记
        if (id === reqId.current && selectedView && e instanceof ApiError && e.status === 404) {
          clearView();
        }
      } finally {
        if (id === reqId.current) setLoading(false);
      }
    },
    [debounced, tag, selectedView, orderBy, listState, mode, sort, inCalendar, hybridSearch, selectedDay, view],
  );

  // ⌘K / Ctrl+K 打开命令面板（编辑器里的行内代码改成了 ⌘/Ctrl+Shift+K）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
        // 有确认框 / 视图编辑框时不要叠一层命令面板，Esc 会同时关掉两层
        if (document.querySelector(".dialog-backdrop")) return;
        e.preventDefault();
        setPaletteOpen((v) => !v);
      }
    };
    addEventListener("keydown", onKey);
    return () => removeEventListener("keydown", onKey);
  }, []);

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

  /** 在现有 hash 上增删筛选项；同时清掉旧版 #lens= 参数 */
  function applyFilters(patch: Record<string, string | null>) {
    const params = new URLSearchParams(location.hash.replace(/^#/, ""));
    for (const [key, value] of Object.entries(patch)) {
      if (value) params.set(key, value);
      else params.delete(key);
    }
    const text = params.toString();
    const hash = text ? `#${text}` : "";
    if (view !== "memos") navigate("/" + hash);
    else history.replaceState(null, "", location.pathname + location.search + hash);
  }

  function selectAll() {
    setSidebarOpen(false);
    clearFocus();
    setOrderBy(null);
    applyFilters({ tag: null, lens: null, state: null, view: null, sort: null });
    setTag(null);
    setListState(null);
    setSelectedView(null);
  }

  function selectTag(t: string | null) {
    setSidebarOpen(false);
    clearFocus();
    applyFilters({ tag: t, state: null });
    setTag(t);
    setListState(null);
  }

  /** 归档 / 回收站；和标签、视图互斥 */
  function selectState(s: MemoListState | null) {
    setSidebarOpen(false);
    clearFocus();
    setOrderBy(null);
    applyFilters({ state: s, tag: null, lens: null, view: null, sort: null });
    setListState(s);
    setTag(null);
    setSelectedView(null);
  }

  /** 保存视图是叠加过滤层：切换时保留 tag / 搜索词，只清掉归档状态 */
  function selectView(id: string) {
    setSidebarOpen(false);
    if (selectedView === id) {
      clearView();
      return;
    }
    clearFocus();
    setOrderBy(null);
    applyFilters({ view: id, state: null, lens: null, sort: null });
    setSelectedView(id);
    setListState(null);
  }

  function clearView() {
    // 回到全部笔记时，若原覆盖值恰好是全部笔记的默认排序，一并从 hash 清掉
    const nextSort = orderBy === "newest" ? null : orderBy;
    if (nextSort !== orderBy) setOrderBy(nextSort);
    // 同时清掉旧版 #lens=，否则刷新后会被重新映射成内置视图
    applyFilters({ view: null, lens: null, sort: nextSort });
    setSelectedView(null);
  }

  /** 列表排序：切回默认排序时清理 hash，非默认排序写入 #sort= 便于刷新与分享 */
  function changeSort(next: ListSort) {
    if (next === effectiveSort) return;
    const override = next === defaultSort ? null : next;
    setOrderBy(override);
    applyFilters({ sort: override });
    if (window.scrollY > 120) window.scrollTo({ top: 0, behavior: "smooth" });
  }

  /** 把当前标签 + 搜索语法 + 隐私筛选合成 AST；已在视图里时把原视图条件也带上 */
  function currentViewFilter(): MemoFilter {
    const active = selectedView ? views.find((v) => v.id === selectedView)?.filter : undefined;
    const state = mergeFilters(
      parseSearchQuery(query),
      normalizeFilter({ tags: tag ? [tag] : undefined }),
    );
    return { version: 1, root: combineFilterNodes(active?.root, filterStateToNode(state)) };
  }

  function openSaveView() {
    setViewDialog({ mode: "create", filter: currentViewFilter() });
  }

  async function createSavedView(name: string, sort: MemoViewSort, filter: MemoFilter, icon: string | null) {
    if (!viewDialog || viewDialog.mode !== "create") return;
    const { view: created } = await api.createView({ name, filter, sort, icon });
    setViewDialog(null);
    await refreshViews();
    // 搜索 / 标签已经转成视图条件，切到新视图时清掉这些临时筛选，避免重复叠加
    setQuery("");
    setDebounced("");
    setTag(null);
    selectView(created.id);
    applyFilters({ tag: null, lens: null });
  }

  async function renameSavedView(name: string, sort: MemoViewSort, filter: MemoFilter, icon: string | null) {
    if (!viewDialog || viewDialog.mode !== "rename") return;
    const id = viewDialog.view.id;
    await api.updateView(id, { name, sort, filter, icon });
    setViewDialog(null);
    refreshViews();
    // 排序可能变了，重新拉当前视图的首屏
    if (selectedView === id) load(true, null);
  }

  async function deleteSavedView(v: MemoView) {
    try {
      await api.deleteView(v.id);
      if (selectedView === v.id) clearView();
      refreshViews();
    } catch (e) {
      window.alert(e instanceof Error ? e.message : String(e));
    }
  }

  async function moveSavedView(v: MemoView, dir: -1 | 1) {
    // 内置视图不参与排序，只在用户视图之间移动
    const userViews = views.filter((x) => !x.builtin);
    const index = userViews.findIndex((x) => x.id === v.id);
    const target = index + dir;
    if (index < 0 || target < 0 || target >= userViews.length) return;
    const ids = userViews.map((x) => x.id);
    [ids[index], ids[target]] = [ids[target], ids[index]];
    try {
      const { views: next } = await api.reorderViews(ids);
      setViews(next);
    } catch (e) {
      window.alert(e instanceof Error ? e.message : String(e));
    }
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
    refreshViews();
    if (selectedView) load(true, null);
  }

  async function setVisibility(id: string, visibility: "private" | "public") {
    const { memo } = await api.setVisibility(id, visibility);
    replaceMemo(memo);
    refreshViews();
    if (selectedView) load(true, null);
  }

  /** 置顶 / 取消置顶：只有在「全部笔记」时间线上才在置顶区与时间线之间搬动 */
  async function togglePin(id: string, next: boolean) {
    const { memo } = await api.setPinned(id, next);
    replaceMemo(memo);
    refreshViews();
    if (selectedView) {
      await load(true, null);
      return;
    }
    if (inCalendar || debounced || tag || selectedView) return;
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
    if (debounced || tag || selectedView) load(true, null);
    else setMemos((prev) => [memo, ...prev]);
    refreshMeta();
  }

  async function update(id: string, content: string, images: UploadImage[] = []) {
    const { memo } = await api.updateMemo(id, content, images);
    replaceMemo(memo);
    refreshMeta();
    if (selectedView) load(true, null);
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
    refreshViews();
    if (selectedView) load(true, null);
  }

  // 当天标题旁的条数用月度聚合，翻页时不会变
  const dayCount =
    monthStats && monthStats.key === calendarMonth
      ? (monthStats.days.find((d) => d.day === selectedDay)?.count ?? 0)
      : memos.length;

  // 定位到某条 memo 时，如果它本来就在列表里，就不再重复渲染
  const listedMemos = focused ? memos.filter((m) => m.id !== focused.id) : memos;
  const listedPinned = focused ? pinned.filter((m) => m.id !== focused.id) : pinned;
  /** 当前有标签 / 搜索语法 / 隐私筛选时才值得保存为视图 */
  const canSaveView = view === "memos" && !selectedView && !listState && !!(tag || query.trim());

  return (
    <div className={"layout" + (sidebarOpen ? " sidebar-open" : "")}>
      <div className="sidebar-scrim" onClick={() => setSidebarOpen(false)} />
      <Sidebar
        user={user}
        stats={stats}
        tags={tags}
        views={views}
        activeView={view === "memos" ? selectedView : null}
        onSelectView={selectView}
        onSaveView={openSaveView}
        onRenameView={(v) => setViewDialog({ mode: "rename", view: v })}
        onDeleteView={deleteSavedView}
        onMoveView={moveSavedView}
        activeTag={view === "memos" ? tag : undefined}
        state={view === "memos" ? listState : null}
        onSelectState={selectState}
        memoCounts={memoCounts}
        view={view}
        unreadInsights={unreadInsights}
        aiWarn={aiWarn}
        onSelectAll={selectAll}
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
        ) : view === "views" ? (
          <ViewsPage onMenu={() => setSidebarOpen(true)} onChanged={refreshViews} />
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
                ) : (
                  <>
                    {selectedView && (
                      <span className="topbar-chip">
                        <ViewIcon icon={activeView?.icon} size={13} />
                        {activeView?.name ?? "视图"}
                        <button className="chip-clear" onClick={clearView} title="移除视图" aria-label="移除视图">
                          <IconX size={13} />
                        </button>
                      </span>
                    )}
                    {tag && (
                      <span className="topbar-chip">
                        <span className="hash">#</span>
                        {tag}
                        <button className="chip-clear" onClick={() => selectTag(null)} title="移除标签筛选" aria-label="移除标签筛选">
                          <IconX size={13} />
                        </button>
                      </span>
                    )}
                    {!selectedView && !tag && "全部笔记"}
                  </>
                )}
              </div>
              {canSaveView && (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm save-view-btn"
                  onClick={openSaveView}
                  title="把当前标签 / 搜索 / 筛选保存为视图"
                >
                  <IconPlus size={13} />
                  <span className="save-view-label">存为视图</span>
                </button>
              )}
              {!inCalendar && (
                <>
                  <div className="search">
                    <span className="search-icon"><IconSearch size={14} /></span>
                    <input
                      ref={searchRef}
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      onFocus={() => setSearchFocused(true)}
                      onBlur={() => setSearchFocused(false)}
                      onKeyDown={(e) => e.key === "Escape" && (setQuery(""), e.currentTarget.blur())}
                      placeholder="搜索 / tag: has: after:…"
                      title="支持 tag:、has:image、has:task、is:public、source:wechat、after:、before:、pinned:"
                    />
                    {query ? (
                      <button className="chip-clear" onClick={() => setQuery("")} aria-label="清除搜索">
                        <IconX size={13} />
                      </button>
                    ) : (
                      <kbd className="kbd" title="打开命令面板">{SEARCH_KBD}</kbd>
                    )}
                  </div>
                  <ListDisplayMenu
                    sort={effectiveSort}
                    defaultSort={defaultSort}
                    sortMode={listSortMode}
                    onSort={changeSort}
                  />
                </>
              )}
            </div>

            {!inCalendar && searchFocused && !query.trim() && (
              <div className="search-hints" role="group" aria-label="搜索语法">
                <span className="search-hints-label muted small">搜索语法</span>
                {SEARCH_SYNTAX_HINTS.map((h) => (
                  <button
                    key={h.label}
                    type="button"
                    className="search-hint"
                    title={h.title}
                    onMouseDown={(e) => e.preventDefault()}
                    onClick={() => {
                      setQuery((v) => (v.trim() ? v.trim() + " " : "") + h.value);
                      searchRef.current?.focus();
                    }}
                  >
                    {h.label}
                  </button>
                ))}
              </div>
            )}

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
                {searchHasText && !activeViewIsPrivate && (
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
                )}
                <div className="search-summary muted small">
                  {!debounced ? (
                    "搜索中…"
                  ) : searchStats ? (
                    <>
                      找到 {searchStats.total} 条
                      {mode !== "semantic" && <> · 关键词 {searchStats.keyword}</>}
                      {mode !== "keyword" && <> · 语义 {searchStats.semantic}</>}
                    </>
                  ) : (
                    <>筛选出 {memos.length} 条</>
                  )}
                </div>
                {searchHasText && !activeViewIsPrivate && (
                  <div className="sort-toggle">
                    <button className={sort === "relevance" ? "on" : ""} onClick={() => setSort("relevance")}>相关度</button>
                    <button className={sort === "time" ? "on" : ""} onClick={() => setSort("time")}>时间</button>
                  </div>
                )}
              </div>
            )}

            {!listState && !inCalendar && (
              <Editor
                key={tag ?? ""}
                initial={tag ? `#${tag} ` : ""}
                tagOptions={tagNames}
                focusSignal={composeFocus}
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
                {/* 从附件库跳过来就是要看这一条，不折叠 */}
                <MemoCard
                  memo={focused}
                  collapsible={false}
                  terms={terms}
                  tagOptions={tagNames}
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
                    tagOptions={tagNames}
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
                  tagOptions={tagNames}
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
                      : debounced || tag || selectedView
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
      {exporting && (
        <ExportDialog
          tags={tags}
          views={views}
          defaultTag={tag}
          defaultView={selectedView}
          onClose={() => setExporting(false)}
        />
      )}
      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        tags={tags}
        views={views}
        canSaveView={canSaveView}
        canSort={view === "memos" && listSortMode === "enabled"}
        sort={effectiveSort}
        theme={theme}
        onNewMemo={() => {
          if (view !== "memos") navigate("/");
          setComposeFocus((n) => n + 1);
          // 焦点落回编辑器后复位，避免切换标签重新挂载时再次抢焦点
          window.setTimeout(() => setComposeFocus(0), 600);
        }}
        onSearch={(q) => {
          if (view !== "memos") navigate("/");
          if (q) {
            setQuery(q);
            setDebounced(q.trim());
          }
          setSearchFocused(true);
          window.setTimeout(() => {
            searchRef.current?.focus();
            searchRef.current?.select();
          }, 0);
        }}
        onSelectTag={selectTag}
        onSelectView={selectView}
        onSaveView={openSaveView}
        onSort={changeSort}
        onToggleTheme={toggle}
        onCyclePalette={cyclePalette}
        onNavigate={navigate}
      />
      {viewDialog && (
        <ViewDialog
          mode={viewDialog.mode}
          initialName={viewDialog.mode === "rename" ? viewDialog.view.name : ""}
          initialSort={
            viewDialog.mode === "rename"
              ? viewDialog.view.sort
              : searchHasText && sort === "relevance"
                ? "relevance"
                : effectiveSort
          }
          initialIcon={viewDialog.mode === "rename" ? viewDialog.view.icon : null}
          initialFilter={viewDialog.mode === "create" ? viewDialog.filter : viewDialog.view.filter}
          onClose={() => setViewDialog(null)}
          onSubmit={
            viewDialog.mode === "create"
              ? (name, sort, filter, icon) => createSavedView(name, sort, filter, icon)
              : (name, sort, filter, icon) => renameSavedView(name, sort, filter, icon)
          }
        />
      )}
    </div>
  );
}
