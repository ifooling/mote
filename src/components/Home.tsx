import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, ApiError, type BatchMemoAction, type ListSort, type Memo, type MemoFilter, type MemoHit, type MemoListState, type MemoView, type MemoViewSort, type MonthStats, type SearchMode, type SearchSort, type SearchStats, type Stats, type TagCount, type UploadImage, type User } from "../api";
import { queryTerms } from "../../shared/segment";
import { mergeFilters, normalizeFilter, parseSearchQuery, SEARCH_SYNTAX_HINTS } from "../../shared/search-query";
import { combineFilterNodes, filterStateToNode, hasPrivateCondition } from "../../shared/filter";
import { confirmDialog, promptDialog } from "./ConfirmDialog";
import { Editor } from "./Editor";
import { ListDisplayMenu, type ListSortMode } from "./ListDisplayMenu";
import { MemoCard } from "./MemoCard";
import { Sidebar } from "./Sidebar";
import { ViewIcon } from "./ViewIcon";
import { useTheme } from "../theme";
import { toast } from "../toast";
import { navigate } from "../router";
import { MonthGrid, defaultDayOfMonth, formatDayLabel, toDayKey, toMonthKey, weekdayName } from "./Calendar";
import { IconMenu, IconPaperclip, IconPin, IconPlus, IconSearch, IconTrash, IconX } from "./Icons";

const InsightsPage = lazy(() => import("./Insights").then((m) => ({ default: m.InsightsPage })));
const StatsPage = lazy(() => import("./Stats").then((m) => ({ default: m.StatsPage })));
const AttachmentLibraryPage = lazy(() => import("./AttachmentLibrary").then((m) => ({ default: m.AttachmentLibraryPage })));
const ViewsPage = lazy(() => import("./ViewsPage").then((m) => ({ default: m.ViewsPage })));
const ReviewPage = lazy(() => import("./ReviewPage").then((m) => ({ default: m.ReviewPage })));
const ExportDialog = lazy(() => import("./ExportDialog").then((m) => ({ default: m.ExportDialog })));
const ImportDialog = lazy(() => import("./ImportDialog").then((m) => ({ default: m.ImportDialog })));
const ViewDialog = lazy(() => import("./ViewDialog").then((m) => ({ default: m.ViewDialog })));
const CommandPalette = lazy(() => import("./CommandPalette").then((m) => ({ default: m.CommandPalette })));

const SubpageFallback = <div className="empty muted small">加载中…</div>;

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

export type HomeView = "memos" | "insights" | "calendar" | "stats" | "attachments" | "views" | "review";

type ViewDialogState =
  | { mode: "create"; filter: MemoFilter }
  | { mode: "rename"; view: MemoView };

export function Home({ user, path, view, onLogout }: { user: User; path: string; view: HomeView; onLogout: () => void }) {
  const [unreadInsights, setUnreadInsights] = useState(0);
  const [aiWarn, setAiWarn] = useState(false);
  const [wechatWarn, setWechatWarn] = useState<string | null>(null);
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
  const [importing, setImporting] = useState(false);
  const [batchMode, setBatchMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [batchBusy, setBatchBusy] = useState(false);
  const lastSelectedIdRef = useRef<string | null>(null);
  const visibleIdsRef = useRef<string[]>([]);
  const [sidebarOpen, setSidebarOpen] = useState(false);
  /** 从附件库或相关笔记跳转过来的 memo：单独放在列表最上方，避免它不在首屏时找不到 */
  const [urlSearch, setUrlSearch] = useState(() => location.search);
  const [focused, setFocused] = useState<Memo | null>(null);
  const [focusError, setFocusError] = useState<string | null>(null);
  const focusRef = useRef<HTMLDivElement>(null);
  const scrolledRef = useRef<string | null>(null);
  const { theme, toggle, palette, cyclePalette } = useTheme();
  const reqId = useRef(0);
  const loadAbortRef = useRef<AbortController | null>(null);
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

  useEffect(() => {
    const onPop = () => setUrlSearch(location.search);
    addEventListener("popstate", onPop);
    return () => removeEventListener("popstate", onPop);
  }, []);

  // 附件库 / 相关笔记跳转：?memo=<id> 时把目标 memo 取出来单独展示（可能在列表很后面，甚至已归档）
  useEffect(() => {
    const id = new URLSearchParams(urlSearch).get("memo");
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
  }, [path, view, urlSearch]);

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
    api.tags().then((r) => setTags(r.tags), () => {});
    refreshViews();
    api.memoCounts().then(setMemoCounts, () => {});
    api.stats().then(setStats, () => {});
  }, [refreshViews]);

  /** 洞察未读数、模型提醒与微信断连状态仅首屏检查一次，减少冗余请求 */
  useEffect(() => {
    api.listInsights().then((r) => setUnreadInsights(r.unread), () => {});
    api.aiSettings().then((r) => setAiWarn(r.needsModelUpdate), () => {});
    api.wechatStatus().then(
      (r) => setWechatWarn(r.status === "error" ? (r.lastError || "微信连接已断开，请前往设置恢复") : null),
      () => {},
    );
  }, []);

  /** 移动端侧栏抽屉打开时锁定背景滚动 */
  useEffect(() => {
    if (!sidebarOpen) return;
    const prev = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = prev;
    };
  }, [sidebarOpen]);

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
      // 取消上一条未完成的列表/搜索请求，避免快速切标签或连续输入浪费连接与 Workers/D1 配额
      loadAbortRef.current?.abort();
      const ac = new AbortController();
      loadAbortRef.current = ac;
      setLoading(true);
      try {
        const r = await api.listMemos(
          {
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
          },
          { signal: ac.signal },
        );
        if (id !== reqId.current) return;
        setMemos((prev) => (reset ? r.memos : [...prev, ...r.memos]));
        if (reset) setPinnedList(r.pinned ?? []);
        setCursor(r.nextCursor);
        setSearchStats(r.stats ?? null);
      } catch (e) {
        if (ac.signal.aborted || (e instanceof DOMException && e.name === "AbortError")) return;
        // 视图在别的标签页被删掉时，URL 里的旧 id 会 404：回到全部笔记
        if (id === reqId.current && selectedView && e instanceof ApiError && e.status === 404) {
          clearView();
        } else if (id === reqId.current) {
          toast.error(e instanceof Error ? `加载失败：${e.message}` : "加载笔记失败");
        }
      } finally {
        if (id === reqId.current) setLoading(false);
      }
    },
    [debounced, tag, selectedView, orderBy, listState, mode, sort, inCalendar, hybridSearch, selectedDay, view],
  );

  useEffect(() => () => loadAbortRef.current?.abort(), []);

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

  // 切列表上下文时退出批量选择，避免跨视图误操作
  useEffect(() => {
    setBatchMode(false);
    setSelectedIds(new Set());
    lastSelectedIdRef.current = null;
  }, [view, listState, tag, selectedView]);

  // 批量模式下按 Esc 快速退出（有弹层或命令面板时不抢 Esc）
  useEffect(() => {
    if (!batchMode) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (document.querySelector(".dialog-backdrop, .command-backdrop")) return;
      setBatchMode(false);
      setSelectedIds(new Set());
      lastSelectedIdRef.current = null;
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [batchMode]);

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
      toast.error(e instanceof Error ? e.message : String(e));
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
      toast.error(e instanceof Error ? e.message : String(e));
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

  // 用 ref 持有最新筛选与加载函数，保证传给 React.memo(MemoCard) 的 9 个回调引用恒定
  const actionCtxRef = useRef({
    selectedView,
    inCalendar,
    debounced,
    tag,
    focusedId: focused?.id ?? null,
    load,
    refreshViews,
    refreshMeta,
    refreshMonth,
    clearFocus,
  });
  actionCtxRef.current = {
    selectedView,
    inCalendar,
    debounced,
    tag,
    focusedId: focused?.id ?? null,
    load,
    refreshViews,
    refreshMeta,
    refreshMonth,
    clearFocus,
  };

  const setLabel = useCallback(
    async (id: string, label: string, value: boolean) => {
      const { memo } = await api.setLabel(id, label, value);
      replaceMemo(memo);
      const ctx = actionCtxRef.current;
      ctx.refreshViews();
      if (ctx.selectedView) ctx.load(true, null);
    },
    [replaceMemo],
  );

  const setVisibility = useCallback(
    async (id: string, visibility: "private" | "public") => {
      const { memo } = await api.setVisibility(id, visibility);
      replaceMemo(memo);
      const ctx = actionCtxRef.current;
      ctx.refreshViews();
      if (ctx.selectedView) ctx.load(true, null);
    },
    [replaceMemo],
  );

  /** 置顶 / 取消置顶：只有在「全部笔记」时间线上才在置顶区与时间线之间搬动 */
  const togglePin = useCallback(
    async (id: string, next: boolean) => {
      const { memo } = await api.setPinned(id, next);
      replaceMemo(memo);
      const ctx = actionCtxRef.current;
      ctx.refreshViews();
      if (ctx.selectedView) {
        await ctx.load(true, null);
        return;
      }
      if (ctx.inCalendar || ctx.debounced || ctx.tag || ctx.selectedView) return;
      if (next) {
        setPinnedList((prev) => (prev.some((m) => m.id === id) ? prev : [memo, ...prev]));
        setMemos((prev) => prev.filter((m) => m.id !== id));
      } else {
        setPinnedList((prev) => prev.filter((m) => m.id !== id));
        // 取消置顶后条目要回到按时间该在的位置，重新拉首屏最稳
        await ctx.load(true, null);
      }
    },
    [replaceMemo],
  );

  async function create(content: string, images: UploadImage[]) {
    const { memo } = await api.createMemo(content, images);
    // 新 memo 若不符合当前筛选，则重新加载；否则直接插入顶部
    if (debounced || tag || selectedView) load(true, null);
    else setMemos((prev) => [memo, ...prev]);
    refreshMeta();
  }

  const update = useCallback(
    async (id: string, content: string, images: UploadImage[] = []) => {
      const { memo } = await api.updateMemo(id, content, images);
      replaceMemo(memo);
      const ctx = actionCtxRef.current;
      ctx.refreshMeta();
      if (ctx.selectedView) ctx.load(true, null);
    },
    [replaceMemo],
  );

  const remove = useCallback(async (id: string) => {
    await api.deleteMemo(id);
    setMemos((prev) => prev.filter((m) => m.id !== id));
    setPinnedList((prev) => prev.filter((m) => m.id !== id));
    const ctx = actionCtxRef.current;
    if (ctx.focusedId === id) ctx.clearFocus();
    ctx.refreshMeta();
    ctx.refreshMonth();
  }, []);

  /** 归档 / 取消归档：当前列表的筛选条件已经不符，直接从列表移走 */
  const setArchived = useCallback(async (id: string, archived: boolean) => {
    await api.archiveMemo(id, archived);
    setMemos((prev) => prev.filter((m) => m.id !== id));
    setPinnedList((prev) => prev.filter((m) => m.id !== id));
    const ctx = actionCtxRef.current;
    if (ctx.focusedId === id) ctx.clearFocus();
    ctx.refreshMeta();
    ctx.refreshMonth();
  }, []);

  const restore = useCallback(async (id: string) => {
    await api.restoreMemo(id);
    setMemos((prev) => prev.filter((m) => m.id !== id));
    const ctx = actionCtxRef.current;
    if (ctx.focusedId === id) ctx.clearFocus();
    ctx.refreshMeta();
    ctx.refreshMonth();
  }, []);

  const purge = useCallback(async (id: string) => {
    await api.purgeMemo(id);
    setMemos((prev) => prev.filter((m) => m.id !== id));
    const ctx = actionCtxRef.current;
    if (ctx.focusedId === id) ctx.clearFocus();
    ctx.refreshMeta();
    ctx.refreshMonth();
  }, []);

  /** 删掉一张图片后，用服务端返回的最新 memo 覆盖卡片（附件列表和索引都已更新） */
  const removeAttachment = useCallback(
    async (_id: string, attachmentId: string) => {
      const { memo } = await api.deleteAttachment(attachmentId);
      if (memo) replaceMemo(memo);
      const ctx = actionCtxRef.current;
      ctx.refreshViews();
      if (ctx.selectedView) ctx.load(true, null);
    },
    [replaceMemo],
  );

  const toggleBatchMode = useCallback(() => {
    setBatchMode((v) => !v);
    setSelectedIds(new Set());
    lastSelectedIdRef.current = null;
  }, []);

  const startBatch = useCallback((id: string) => {
    setBatchMode(true);
    setSelectedIds(new Set([id]));
    lastSelectedIdRef.current = id;
  }, []);

  const toggleSelect = useCallback((id: string, shiftKey = false) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      const anchor = lastSelectedIdRef.current;
      const list = visibleIdsRef.current;
      if (shiftKey && anchor && anchor !== id) {
        const a = list.indexOf(anchor);
        const b = list.indexOf(id);
        if (a !== -1 && b !== -1) {
          const [from, to] = a < b ? [a, b] : [b, a];
          for (let i = from; i <= to; i++) next.add(list[i]);
          lastSelectedIdRef.current = id;
          return next;
        }
      }
      if (next.has(id)) next.delete(id);
      else next.add(id);
      lastSelectedIdRef.current = id;
      return next;
    });
  }, []);

  async function handleRenameTag(from: string) {
    const next = await promptDialog({
      title: `重命名 / 合并标签 #${from}`,
      message: "输入新的标签名（支持层级如 a/b）。如果目标标签已存在，两条标签下的笔记会自动合并；子标签也会一并迁移。",
      defaultValue: from,
      placeholder: "例如 工作/项目",
      confirmLabel: "确定",
      validate: (v) => {
        const clean = v.trim().replace(/^#/, "");
        if (!clean) return "请输入标签名";
        if (/[\s#]/.test(clean)) return "标签名不能包含空格或 #";
        if (clean === from) return "新标签名与原标签相同";
        if (clean.startsWith(from + "/")) return "不能移动到自身的子标签下";
        return null;
      },
    });
    if (next === null) return;
    const to = next.trim().replace(/^#/, "");
    try {
      const r = await api.renameTag(from, to);
      toast.success(
        r.merged
          ? `已将 #${from} 合并到 #${to}（更新 ${r.updated} 条笔记）`
          : `已将 #${from} 重命名为 #${to}（更新 ${r.updated} 条笔记）`,
      );
      if (tag === from || tag?.startsWith(from + "/")) {
        const nextTag = tag === from ? to : to + tag.slice(from.length);
        selectTag(nextTag);
      } else {
        load(true, null);
      }
      refreshMeta();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "重命名标签失败");
    }
  }

  async function handleDeleteTag(target: string) {
    const ok = await confirmDialog({
      title: `删除标签 #${target}？`,
      message: "会从包含该标签（及其子标签）的笔记正文中移除标签文字，笔记本身不会被删除。如果某条笔记只有该标签而无其他内容，会自动跳过。",
      confirmLabel: "删除标签",
      danger: true,
    });
    if (!ok) return;
    try {
      const r = await api.deleteTag(target);
      const suffix = r.skipped > 0 ? `，跳过 ${r.skipped} 条仅含标签的笔记` : "";
      toast.success(`已移除 #${target}（更新 ${r.updated} 条笔记${suffix}）`);
      if (tag === target || tag?.startsWith(target + "/")) selectTag(null);
      else load(true, null);
      refreshMeta();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "删除标签失败");
    }
  }

  async function handleEmptyTrash() {
    const ok = await confirmDialog({
      title: "清空回收站？",
      message: "回收站中的全部笔记及其附件将被彻底删除，无法恢复。",
      confirmLabel: "彻底清空",
      danger: true,
    });
    if (!ok) return;
    setBatchBusy(true);
    try {
      let totalPurged = 0;
      let remaining = 0;
      for (let i = 0; i < 10; i++) {
        const r = await api.emptyTrash();
        totalPurged += r.purged;
        remaining = r.remaining;
        if (remaining === 0 || r.purged === 0) break;
      }
      toast.success(
        remaining > 0 ? `已清理 ${totalPurged} 条，仍有 ${remaining} 条，请再次点击继续` : `已清空回收站（共 ${totalPurged} 条）`,
      );
      setBatchMode(false);
      setSelectedIds(new Set());
      load(true, null);
      refreshMeta();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "清空回收站失败");
    } finally {
      setBatchBusy(false);
    }
  }

  async function runBatch(action: BatchMemoAction) {
    const ids = [...selectedIds];
    if (!ids.length || batchBusy) return;
    let tagArg: string | undefined;

    if (action === "addTag" || action === "removeTag") {
      const raw = await promptDialog({
        title: action === "addTag" ? `为 ${ids.length} 条笔记添加标签` : `从 ${ids.length} 条笔记移除标签`,
        placeholder: "输入标签名（如 读书 或 项目/mote）",
        confirmLabel: action === "addTag" ? "添加" : "移除",
        validate: (v) => {
          const clean = v.trim().replace(/^#/, "");
          if (!clean) return "请输入标签名";
          if (/[\s#]/.test(clean)) return "标签名不能包含空格或 #";
          return null;
        },
      });
      if (raw === null) return;
      tagArg = raw.trim().replace(/^#/, "");
    } else if (action === "trash" || action === "purge") {
      const ok = await confirmDialog({
        title: action === "purge" ? `彻底删除选中的 ${ids.length} 条笔记？` : `将选中的 ${ids.length} 条笔记移到回收站？`,
        message:
          action === "purge"
            ? "正文、图片和分享记录会立即删除，无法恢复。"
            : "笔记会在回收站保留 30 天，分享链接会立即失效。",
        confirmLabel: action === "purge" ? "彻底删除" : "移到回收站",
        danger: true,
      });
      if (!ok) return;
    }

    setBatchBusy(true);
    try {
      const r = await api.batchMemos({ ids, action, tag: tagArg });
      const labels: Record<BatchMemoAction, string> = {
        archive: "已归档",
        unarchive: "已取消归档",
        trash: "已移入回收站",
        restore: "已恢复",
        purge: "已彻底删除",
        addTag: `已添加 #${tagArg}`,
        removeTag: `已移除 #${tagArg}`,
      };
      toast.success(`${labels[action]} ${r.affected} 条${r.skipped ? `（跳过 ${r.skipped} 条）` : ""}`);
      setSelectedIds(new Set());
      setBatchMode(false);
      load(true, null);
      refreshMeta();
      refreshMonth();
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "批量操作失败");
    } finally {
      setBatchBusy(false);
    }
  }

  // 当天标题旁的条数用月度聚合，翻页时不会变
  const dayCount =
    monthStats && monthStats.key === calendarMonth
      ? (monthStats.days.find((d) => d.day === selectedDay)?.count ?? 0)
      : memos.length;

  // 定位到某条 memo 时，如果它本来就在列表里，就不再重复渲染
  const listedMemos = focused ? memos.filter((m) => m.id !== focused.id) : memos;
  const listedPinned = focused ? pinned.filter((m) => m.id !== focused.id) : pinned;
  const visibleIds = [
    ...(!listState && !inCalendar ? listedPinned.map((m) => m.id) : []),
    ...listedMemos.map((m) => m.id),
  ];
  visibleIdsRef.current = visibleIds;
  const allVisibleSelected = visibleIds.length > 0 && visibleIds.every((id) => selectedIds.has(id));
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
        wechatWarn={wechatWarn}
        onSelectAll={selectAll}
        onSelectTag={selectTag}
        onRenameTag={handleRenameTag}
        onDeleteTag={handleDeleteTag}
        onImport={() => {
          setSidebarOpen(false);
          setImporting(true);
        }}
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
          <Suspense fallback={SubpageFallback}>
            <InsightsPage path={path} onMenu={() => setSidebarOpen(true)} onUnreadChange={setUnreadInsights} />
          </Suspense>
        ) : view === "stats" ? (
          <Suspense fallback={SubpageFallback}>
            <StatsPage onMenu={() => setSidebarOpen(true)} />
          </Suspense>
        ) : view === "attachments" ? (
          <Suspense fallback={SubpageFallback}>
            <AttachmentLibraryPage onMenu={() => setSidebarOpen(true)} />
          </Suspense>
        ) : view === "views" ? (
          <Suspense fallback={SubpageFallback}>
            <ViewsPage onMenu={() => setSidebarOpen(true)} onChanged={refreshViews} />
          </Suspense>
        ) : view === "review" ? (
          <Suspense fallback={SubpageFallback}>
            <ReviewPage tags={tags} onMenu={() => setSidebarOpen(true)} onChanged={refreshMeta} />
          </Suspense>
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
                      <button
                        type="button"
                        className="kbd kbd-btn"
                        title="打开命令面板"
                        aria-label="打开命令面板"
                        onClick={() => setPaletteOpen(true)}
                      >
                        {SEARCH_KBD}
                      </button>
                    )}
                  </div>
                  <ListDisplayMenu
                    sort={effectiveSort}
                    defaultSort={defaultSort}
                    sortMode={listSortMode}
                    onSort={changeSort}
                    batchMode={batchMode}
                    onToggleBatch={toggleBatchMode}
                  />
                </>
              )}
            </div>

            {!inCalendar && listState === "trash" && (
              <div className="trash-banner">
                <span className="muted small">回收站里的笔记将在 30 天后自动彻底清除，分享链接已失效。</span>
                {(memoCounts?.trash ?? listedMemos.length) > 0 && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm danger-text"
                    disabled={batchBusy}
                    onClick={handleEmptyTrash}
                  >
                    <IconTrash size={13} />
                    <span>清空回收站</span>
                  </button>
                )}
              </div>
            )}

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
                draftKey={`mote:draft:new:${user.id}`}
                initial={tag ? `#${tag} ` : ""}
                tagOptions={tagNames}
                focusSignal={composeFocus}
                onSubmit={create}
              />
            )}

            {!inCalendar && focused && (
              <div className="memo-list focus-list" ref={focusRef}>
                <div className="pinned-label focus-label">
                  <IconPaperclip size={12} /> 定位笔记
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
                    selectable={batchMode}
                    selected={selectedIds.has(m.id)}
                    onToggleSelect={toggleSelect}
                    onStartBatch={startBatch}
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
                  selectable={batchMode}
                  selected={selectedIds.has(m.id)}
                  onToggleSelect={toggleSelect}
                  onStartBatch={!inCalendar ? startBatch : undefined}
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
      {view === "memos" && !listState && !batchMode && (
        <button
          type="button"
          className="mobile-fab"
          aria-label="新建笔记"
          title="新建笔记"
          onClick={() => {
            setComposeFocus((n) => n + 1);
            window.setTimeout(() => setComposeFocus(0), 600);
          }}
        >
          <IconPlus size={20} />
        </button>
      )}
      {!inCalendar &&
        batchMode &&
        createPortal(
          <div className="batch-dock" role="region" aria-label="批量操作">
            <span className="batch-dock-count">
              已选 <b>{selectedIds.size}</b> 条
            </span>
            <button
              type="button"
              className="batch-dock-btn"
              onClick={() => setSelectedIds(allVisibleSelected ? new Set() : new Set(visibleIds))}
            >
              {allVisibleSelected ? "取消全选" : "全选"}
            </button>
            <span className="batch-dock-sep" aria-hidden="true" />
            {listState === "trash" ? (
              <>
                <button
                  type="button"
                  className="batch-dock-btn"
                  disabled={!selectedIds.size || batchBusy}
                  onClick={() => runBatch("restore")}
                >
                  恢复
                </button>
                <button
                  type="button"
                  className="batch-dock-btn danger"
                  disabled={!selectedIds.size || batchBusy}
                  onClick={() => runBatch("purge")}
                >
                  彻底删除
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  className="batch-dock-btn"
                  disabled={!selectedIds.size || batchBusy}
                  onClick={() => runBatch("addTag")}
                >
                  + 标签
                </button>
                <button
                  type="button"
                  className="batch-dock-btn"
                  disabled={!selectedIds.size || batchBusy}
                  onClick={() => runBatch("removeTag")}
                >
                  - 标签
                </button>
                <button
                  type="button"
                  className="batch-dock-btn"
                  disabled={!selectedIds.size || batchBusy}
                  onClick={() => runBatch(listState === "archived" ? "unarchive" : "archive")}
                >
                  {listState === "archived" ? "取消归档" : "归档"}
                </button>
                <button
                  type="button"
                  className="batch-dock-btn danger"
                  disabled={!selectedIds.size || batchBusy}
                  onClick={() => runBatch("trash")}
                >
                  移入回收站
                </button>
              </>
            )}
            <span className="batch-dock-sep" aria-hidden="true" />
            <button
              type="button"
              className="icon-btn batch-dock-close"
              title="退出批量管理（Esc）"
              aria-label="退出批量管理"
              onClick={() => {
                setBatchMode(false);
                setSelectedIds(new Set());
                lastSelectedIdRef.current = null;
              }}
            >
              <IconX size={14} />
            </button>
          </div>,
          document.body,
        )}
      {importing && (
        <Suspense fallback={null}>
          <ImportDialog
            onClose={() => setImporting(false)}
            onImported={() => {
              load(true, null);
              refreshMeta();
              refreshMonth();
            }}
          />
        </Suspense>
      )}
      {exporting && (
        <Suspense fallback={null}>
          <ExportDialog
            tags={tags}
            views={views}
            defaultTag={tag}
            defaultView={selectedView}
            onClose={() => setExporting(false)}
          />
        </Suspense>
      )}
      {paletteOpen && (
        <Suspense fallback={null}>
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
            onImport={() => setImporting(true)}
            canBatch={view === "memos"}
            onToggleBatch={toggleBatchMode}
            onNavigate={navigate}
          />
        </Suspense>
      )}
      {viewDialog && (
        <Suspense fallback={null}>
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
        </Suspense>
      )}
    </div>
  );
}
