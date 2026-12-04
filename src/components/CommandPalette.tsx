import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import type { ListSort, MemoView, TagCount } from "../api";
import { LIST_SORT_OPTIONS, SortIcon } from "./ListDisplayMenu";
import { ViewIcon } from "./ViewIcon";
import {
  IconCalendar,
  IconChart,
  IconCheckSquare,
  IconCompass,
  IconDiamond,
  IconHistory,
  IconImage,
  IconNotes,
  IconSearch,
  IconSparkles,
  IconUser,
  ThemeIcon,
} from "./Icons";

export interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  tags: TagCount[];
  views: MemoView[];
  canSaveView: boolean;
  canSort: boolean;
  sort: ListSort;
  theme: string;
  onNewMemo: () => void;
  onSearch: (query: string) => void;
  onSelectTag: (tag: string) => void;
  onSelectView: (id: string) => void;
  onSaveView: () => void;
  onSort: (next: ListSort) => void;
  onToggleTheme: () => void;
  onCyclePalette: () => void;
  onImport: () => void;
  canBatch?: boolean;
  onToggleBatch?: () => void;
  onNavigate: (path: string) => void;
}

interface Command {
  id: string;
  group: string;
  label: string;
  hint?: string;
  icon?: ReactNode;
  keywords?: string;
  run: () => void;
}

const IS_APPLE = typeof navigator !== "undefined" && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);
const MOD_KEY = IS_APPLE ? "⌘K" : "Ctrl+K";
const MAX_PER_GROUP = 8;

function scoreMatch(cmd: Command, q: string): boolean {
  if (!q) return true;
  return `${cmd.label} ${cmd.group} ${cmd.keywords ?? ""}`.toLowerCase().includes(q);
}

/** ⌘K 命令面板：新建 / 搜索 / 切标签 / 切视图 / 切主题 / 跳转页面 */
export function CommandPalette(props: CommandPaletteProps) {
  const { open, onClose, tags, views, canSaveView, canSort, sort, theme, onNewMemo, onSearch, onSelectTag, onSelectView, onSaveView, onSort, onToggleTheme, onCyclePalette, onImport, canBatch, onToggleBatch, onNavigate } = props;
  const [query, setQuery] = useState("");
  const [active, setActive] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const commands = useMemo<Command[]>(() => {
    const close = (fn: () => void) => () => {
      onClose();
      fn();
    };
    return [
      {
        id: "new",
        group: "操作",
        label: "新建笔记",
        hint: "聚焦编辑器",
        icon: <IconNotes size={15} />,
        keywords: "new memo compose write 写作 新建",
        run: close(onNewMemo),
      },
      {
        id: "search",
        group: "操作",
        label: "搜索 memo",
        hint: "支持 tag: has: after:",
        icon: <IconSearch size={15} />,
        keywords: "find query 搜索 查找",
        run: close(() => onSearch("")),
      },
      ...(canSaveView
        ? [
            {
              id: "save-view",
              group: "操作",
              label: "保存当前筛选为视图",
              icon: <IconDiamond size={15} />,
              keywords: "view save filter 视图 保存",
              run: close(onSaveView),
            } satisfies Command,
          ]
        : []),
      {
        id: "theme",
        group: "操作",
        label: "切换主题",
        hint: theme === "system" ? "跟随系统" : theme === "light" ? "亮色" : "暗色",
        icon: <ThemeIcon theme={theme} size={15} />,
        keywords: "theme dark light 主题 暗色 亮色",
        run: close(onToggleTheme),
      },
      {
        id: "palette",
        group: "操作",
        label: "切换配色",
        icon: <IconSparkles size={15} />,
        keywords: "palette color 配色 颜色",
        run: close(onCyclePalette),
      },
      ...(canSort
        ? LIST_SORT_OPTIONS.map((o) => ({
            id: `sort-${o.value}`,
            group: "排序",
            label: `按${o.label}排序`,
            hint: sort === o.value ? "当前" : undefined,
            icon: <SortIcon sort={o.value} size={15} />,
            keywords: `sort order 排序 ${o.value} ${o.label}`,
            run: close(() => onSort(o.value)),
          }))
        : []),
      ...views.map((v) => ({
        id: `view-${v.id}`,
        group: "视图",
        label: v.name,
        hint: `${v.count} 条`,
        icon: <ViewIcon icon={v.icon} size={15} />,
        keywords: "view 视图",
        run: close(() => onSelectView(v.id)),
      })),
      ...[...tags].sort((a, b) => b.count - a.count).map((t) => ({
        id: `tag-${t.tag}`,
        group: "标签",
        label: `#${t.tag}`,
        hint: `${t.count}`,
        icon: <span className="command-hash">#</span>,
        keywords: "tag 标签",
        run: close(() => onSelectTag(t.tag)),
      })),
      {
        id: "page-views",
        group: "页面",
        label: "管理视图",
        icon: <IconDiamond size={15} />,
        keywords: "views manage 视图 管理",
        run: close(() => onNavigate("/views")),
      },
      {
        id: "page-memos",
        group: "页面",
        label: "全部笔记",
        icon: <IconNotes size={15} />,
        keywords: "home memos 笔记",
        run: close(() => onNavigate("/")),
      },
      {
        id: "page-calendar",
        group: "页面",
        label: "日历",
        icon: <IconCalendar size={15} />,
        keywords: "calendar 日历",
        run: close(() => onNavigate("/calendar")),
      },
      {
        id: "page-review",
        group: "页面",
        label: "回顾（随机漫步 / 那年今日）",
        icon: <IconHistory size={15} />,
        keywords: "review random on this day 回顾 随机漫步 那年今日",
        run: close(() => onNavigate("/review")),
      },
      {
        id: "action-import",
        group: "操作",
        label: "导入笔记（JSON / flomo / Markdown）",
        icon: <IconNotes size={15} />,
        keywords: "import flomo json markdown 导入",
        run: close(onImport),
      },
      ...(canBatch && onToggleBatch
        ? [
            {
              id: "action-batch",
              group: "操作",
              label: "批量管理笔记",
              hint: "多选加标签 / 归档 / 删除",
              icon: <IconCheckSquare size={15} />,
              keywords: "batch multi select 批量 多选 管理",
              run: close(onToggleBatch),
            } satisfies Command,
          ]
        : []),
      {
        id: "page-stats",
        group: "页面",
        label: "统计",
        icon: <IconChart size={15} />,
        keywords: "stats 统计",
        run: close(() => onNavigate("/stats")),
      },
      {
        id: "page-attachments",
        group: "页面",
        label: "附件",
        icon: <IconImage size={15} />,
        keywords: "attachments 附件 图片 语音",
        run: close(() => onNavigate("/attachments")),
      },
      {
        id: "page-insights",
        group: "页面",
        label: "洞察",
        icon: <IconSparkles size={15} />,
        keywords: "insights 洞察",
        run: close(() => onNavigate("/insights")),
      },
      {
        id: "page-explore",
        group: "页面",
        label: "漫游（公开主页）",
        icon: <IconCompass size={15} />,
        keywords: "explore public 漫游 公开",
        run: close(() => onNavigate("/explore")),
      },
      {
        id: "page-settings",
        group: "页面",
        label: "设置",
        icon: <IconUser size={15} />,
        keywords: "settings 设置 账号",
        run: close(() => onNavigate("/settings/account")),
      },
    ];
  }, [canBatch, canSaveView, canSort, onCyclePalette, onImport, onNavigate, onNewMemo, onSaveView, onSearch, onSelectTag, onSelectView, onSort, onToggleBatch, onToggleTheme, sort, theme, tags, views, onClose]);

  const q = query.trim().toLowerCase();
  const filtered = useMemo(() => {
    if (!q) return commands;
    const hits = commands.filter((c) => scoreMatch(c, q));
    // 输入文字时永远把「搜索这段文字」放在最前，回车即可搜索
    return [
      {
        id: "search-query",
        group: "搜索",
        label: `搜索「${query.trim()}」`,
        hint: "在笔记中检索",
        icon: <IconSearch size={15} />,
        run: () => {
          onClose();
          onSearch(query.trim());
        },
      } satisfies Command,
      ...hits,
    ];
  }, [commands, q, query, onClose, onSearch]);

  // 同组最多显示 MAX_PER_GROUP 条，标签多时不会把面板撑爆
  const shown = useMemo(() => {
    const counts = new Map<string, number>();
    return filtered.filter((c) => {
      const n = counts.get(c.group) ?? 0;
      if (n >= MAX_PER_GROUP) return false;
      counts.set(c.group, n + 1);
      return true;
    });
  }, [filtered]);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setActive(0);
    // 等 portal 挂上再聚焦
    const t = window.setTimeout(() => inputRef.current?.focus(), 0);
    return () => window.clearTimeout(t);
  }, [open]);

  useEffect(() => setActive(0), [query]);

  useEffect(() => {
    setActive((i) => Math.min(i, Math.max(0, shown.length - 1)));
  }, [shown.length]);

  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, onClose]);

  useEffect(() => {
    listRef.current?.querySelector<HTMLElement>(`[data-index="${active}"]`)?.scrollIntoView({ block: "nearest" });
  }, [active]);

  if (!open) return null;

  function choose(index: number) {
    const cmd = shown[index];
    if (cmd) cmd.run();
  }

  function onKeyDown(e: ReactKeyboardEvent<HTMLInputElement>) {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setActive((i) => (shown.length ? (i + 1) % shown.length : 0));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setActive((i) => (shown.length ? (i - 1 + shown.length) % shown.length : 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      choose(active);
    } else if (e.key === "Escape") {
      e.preventDefault();
      onClose();
    }
  }

  let lastGroup = "";
  return createPortal(
    <div className="command-backdrop" role="presentation" onMouseDown={onClose}>
      <div
        className="command-palette"
        role="dialog"
        aria-modal="true"
        aria-label="命令面板"
        onMouseDown={(e) => e.stopPropagation()}
      >
        <div className="command-input-wrap">
          <IconSearch size={16} className="command-search-icon" />
          <input
            ref={inputRef}
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            onKeyDown={onKeyDown}
            placeholder="新建、搜索、切标签 / 视图、切主题…"
            aria-label="命令"
            aria-controls="command-list"
            aria-activedescendant={shown[active] ? `command-${shown[active].id}` : undefined}
          />
          <kbd className="kbd">Esc</kbd>
        </div>
        <div className="command-list" id="command-list" ref={listRef} role="listbox" aria-label="命令列表">
          {shown.length === 0 && <div className="command-empty muted">没有匹配的命令</div>}
          {shown.map((cmd, i) => {
            const header = cmd.group !== lastGroup ? cmd.group : null;
            lastGroup = cmd.group;
            return (
              <div key={cmd.id}>
                {header && <div className="command-group">{header}</div>}
                <button
                  type="button"
                  id={`command-${cmd.id}`}
                  data-index={i}
                  role="option"
                  aria-selected={i === active}
                  className={"command-item" + (i === active ? " active" : "")}
                  onMouseEnter={() => setActive(i)}
                  onClick={() => cmd.run()}
                >
                  <span className="command-icon">{cmd.icon}</span>
                  <span className="command-label">{cmd.label}</span>
                  {cmd.hint && <span className="command-hint">{cmd.hint}</span>}
                </button>
              </div>
            );
          })}
        </div>
        <div className="command-foot muted small">
          <span><kbd className="kbd">↑</kbd><kbd className="kbd">↓</kbd> 选择</span>
          <span><kbd className="kbd">Enter</kbd> 执行</span>
          <span className="command-foot-mod">{MOD_KEY} 打开 / 关闭</span>
        </div>
      </div>
    </div>,
    document.body,
  );
}
