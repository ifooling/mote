import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api, type MemoListState, type MemoView, type Stats, type TagCount, type UsageMetric, type UsageSnapshot, type User } from "../api";
import { heatLevel } from "../heat";
import { navigate } from "../router";
import { PALETTE_LABEL, PALETTE_OPTIONS, type PalettePref } from "../theme";
import { confirmDialog } from "./ConfirmDialog";
import { ViewIcon } from "./ViewIcon";
import {
  BrandMark,
  IconArchive,
  IconCalendar,
  IconChevronDown,
  IconChevronRight,
  IconCompass,
  IconDiamond,
  IconHistory,
  IconImage,
  IconMore,
  IconNotes,
  IconPlus,
  IconSparkles,
  IconTrash,
  ThemeIcon,
} from "./Icons";

interface TagNode {
  name: string;
  path: string;
  count: number;
  children: TagNode[];
}

function buildTree(tags: TagCount[]): TagNode[] {
  const root: TagNode = { name: "", path: "", count: 0, children: [] };
  for (const { tag, count } of tags) {
    let node = root;
    const parts = tag.split("/");
    parts.forEach((part, i) => {
      const path = parts.slice(0, i + 1).join("/");
      let child = node.children.find((c) => c.name === part);
      if (!child) {
        child = { name: part, path, count: 0, children: [] };
        node.children.push(child);
      }
      if (i === parts.length - 1) child.count += count;
      node = child;
    });
  }
  return root.children;
}

function TagItem({
  node,
  active,
  onSelect,
  onRename,
  onDelete,
  depth,
  forceOpen,
}: {
  node: TagNode;
  active: string | null | undefined;
  onSelect: (t: string) => void;
  onRename: (t: string) => void;
  onDelete: (t: string) => void;
  depth: number;
  forceOpen?: boolean;
}) {
  const hasChildren = node.children.length > 0;
  const containsActive = !!active && active.startsWith(node.path + "/");
  const [open, setOpen] = useState(containsActive);
  const [menuPos, setMenuPos] = useState<{ top?: number; bottom?: number; right: number } | null>(null);
  const wrapRef = useRef<HTMLDivElement>(null);
  const btnRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menu = menuPos !== null;

  // 选中的是子标签或正在过滤时自动展开
  useEffect(() => {
    if (containsActive || forceOpen) setOpen(true);
  }, [containsActive, forceOpen]);

  useEffect(() => {
    if (!menu) return;
    const close = () => setMenuPos(null);
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!wrapRef.current?.contains(target) && !menuRef.current?.contains(target)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [menu]);

  function toggleMenu() {
    if (menu) {
      setMenuPos(null);
      return;
    }
    const rect = btnRef.current?.getBoundingClientRect();
    if (!rect) return;
    const right = Math.max(8, window.innerWidth - rect.right);
    const spaceBelow = window.innerHeight - rect.bottom;
    // 默认向下贴合触发按钮展开，避免遮挡上方视图；靠近窗口底边时再自动向上翻转
    if (spaceBelow < 104) {
      setMenuPos({ bottom: window.innerHeight - rect.top + 4, right });
    } else {
      setMenuPos({ top: rect.bottom + 4, right });
    }
  }

  return (
    <li>
      <div
        ref={wrapRef}
        className={"nav-item tag-item" + (active === node.path ? " active" : "") + (menu ? " menu-open" : "")}
        style={{ paddingLeft: 8 + depth * 14 }}
        onClick={() => onSelect(node.path)}
      >
        <span
          className={"caret" + (hasChildren ? "" : " hidden") + (open ? " open" : "")}
          onClick={(e) => {
            e.stopPropagation();
            setOpen((v) => !v);
          }}
        >
          <IconChevronRight size={13} />
        </span>
        <span className="hash">#</span>
        <span className="tag-name">{node.name}</span>
        {node.count > 0 && <span className="count">{node.count}</span>}
        <button
          ref={btnRef}
          type="button"
          className="icon-btn tag-menu-btn"
          title={`管理标签 #${node.path}`}
          aria-label={`管理标签 #${node.path}`}
          aria-haspopup="menu"
          aria-expanded={menu}
          onClick={(e) => {
            e.stopPropagation();
            toggleMenu();
          }}
        >
          <IconMore size={13} />
        </button>
        {menu &&
          menuPos &&
          createPortal(
            <div
              ref={menuRef}
              className="menu tag-menu"
              role="menu"
              style={{
                position: "fixed",
                top: menuPos.top !== undefined ? `${menuPos.top}px` : "auto",
                bottom: menuPos.bottom !== undefined ? `${menuPos.bottom}px` : "auto",
                right: `${menuPos.right}px`,
              }}
              onClick={(e) => e.stopPropagation()}
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuPos(null);
                  onRename(node.path);
                }}
              >
                重命名 / 合并…
              </button>
              <div className="menu-sep" />
              <button
                type="button"
                role="menuitem"
                className="danger"
                onClick={() => {
                  setMenuPos(null);
                  onDelete(node.path);
                }}
              >
                删除标签
              </button>
            </div>,
            document.body,
          )}
      </div>
      {hasChildren && open && (
        <ul>
          {node.children.map((c) => (
            <TagItem
              key={c.path}
              node={c}
              active={active}
              onSelect={onSelect}
              onRename={onRename}
              onDelete={onDelete}
              depth={depth + 1}
              forceOpen={forceOpen}
            />
          ))}
        </ul>
      )}
    </li>
  );
}

/** 保存视图：点击切换筛选；右侧菜单重命名 / 排序 / 删除 */
function ViewItem({
  view,
  active,
  first,
  last,
  onSelect,
  onRename,
  onDelete,
  onMove,
}: {
  view: MemoView;
  active: boolean;
  first: boolean;
  last: boolean;
  onSelect: () => void;
  onRename: () => void;
  onDelete: () => void;
  onMove: (dir: -1 | 1) => void;
}) {
  const [menu, setMenu] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) return;
    const onDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setMenu(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenu(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menu]);

  return (
    <div
      ref={wrapRef}
      className={"nav-item view-item" + (active ? " active" : "") + (view.builtin ? " builtin" : "")}
    >
      <button type="button" className="view-select" onClick={onSelect} title={view.name}>
        <span className="nav-icon">
          <ViewIcon icon={view.icon} size={15} />
        </span>
        <span className="view-name">{view.name}</span>
        {view.count > 0 && <span className="count">{view.count}</span>}
      </button>
      {!view.builtin && (
        <button
          type="button"
          className="icon-btn view-menu-btn"
          aria-label={`${view.name} 的更多操作`}
          aria-haspopup="menu"
          aria-expanded={menu}
          onClick={() => setMenu((v) => !v)}
        >
          <IconMore size={14} />
        </button>
      )}
      {!view.builtin && menu && (
        <div className="menu view-menu" role="menu">
          <button role="menuitem" onClick={() => { setMenu(false); onRename(); }}>编辑视图</button>
          <button role="menuitem" disabled={first} onClick={() => { setMenu(false); onMove(-1); }}>上移</button>
          <button role="menuitem" disabled={last} onClick={() => { setMenu(false); onMove(1); }}>下移</button>
          <div className="menu-sep" />
          <button
            role="menuitem"
            className="danger"
            onClick={async () => {
              setMenu(false);
              const ok = await confirmDialog({
                title: `删除视图「${view.name}」？`,
                message: "只删除这个筛选视图，视图里的笔记不会受影响。",
                confirmLabel: "删除视图",
                danger: true,
              });
              if (ok) onDelete();
            }}
          >
            删除视图
          </button>
        </div>
      )}
    </div>
  );
}

const WEEKS = 16;

function Heatmap({ data }: { data: Stats["heatmap"] }) {
  const cells = useMemo(() => {
    const map = new Map(data.map((d) => [d.day, d.count]));
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    // 以周为列，最后一列结束于本周六
    const end = new Date(today);
    end.setDate(end.getDate() + (6 - end.getDay()));
    const out: { day: string; count: number; future: boolean }[] = [];
    for (let i = WEEKS * 7 - 1; i >= 0; i--) {
      const d = new Date(end);
      d.setDate(end.getDate() - i);
      const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
      out.push({ day: key, count: map.get(key) ?? 0, future: d > today });
    }
    return out;
  }, [data]);

  return (
    <div className="heatmap">
      {cells.map((c) => (
        <span
          key={c.day}
          className={`cell l${heatLevel(c.count)}${c.future ? " future" : ""}`}
          title={`${c.day} · ${c.count} 条`}
        />
      ))}
    </div>
  );
}

type Popover = "menu" | "usage" | null;

/** 底部一行：账户菜单 + 用量圆环。两个弹层都点击打开、互斥，点外面或 Esc 关闭 */
function SidebarBottom(props: Props) {
  const [pop, setPop] = useState<Popover>(null);
  const rowRef = useRef<HTMLDivElement>(null);
  const cardRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!pop) return;
    const close = () => setPop(null);
    const onDown = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!rowRef.current?.contains(t) && !cardRef.current?.contains(t)) close();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") close();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", close);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
    };
  }, [pop]);
  const toggle = (p: Popover) => () => setPop((v) => (v === p ? null : p));
  return (
    <div className="sidebar-bottom" ref={rowRef}>
      <AccountMenu {...props} open={pop === "menu"} onToggle={toggle("menu")} onClose={() => setPop(null)} />
      {props.user.role === "admin" && <UsageRing open={pop === "usage"} onToggle={toggle("usage")} rowRef={rowRef} cardRef={cardRef} />}
    </div>
  );
}

const THEME_LABEL: Record<string, string> = { system: "跟随系统", light: "亮色", dark: "暗色" };

/** 账户菜单：主题、配色、设置、导出，分隔线下是退出登录 */
function AccountMenu({
  user, aiWarn, wechatWarn, onImport, onExport, onLogout, theme, onToggleTheme, palette, onCyclePalette, open, onToggle, onClose,
}: Pick<Props, "user" | "aiWarn" | "wechatWarn" | "onImport" | "onExport" | "onLogout" | "theme" | "onToggleTheme" | "palette" | "onCyclePalette"> & { open: boolean; onToggle: () => void; onClose: () => void }) {
  const pick = (fn: () => void) => () => {
    onClose();
    fn();
  };
  const swatch = PALETTE_OPTIONS.find((p) => p.key === palette)?.swatch ?? "#2F6F5E";
  return (
    <div className="account">
      {open && (
        <div className="menu account-menu" role="menu">
          <button role="menuitem" onClick={onToggleTheme}>
            主题<span className="menu-value">{THEME_LABEL[theme] ?? theme}</span>
          </button>
          <button role="menuitem" onClick={onCyclePalette}>
            配色
            <span className="menu-value">
              <span className="palette-dot" style={{ background: swatch }} />
              {PALETTE_LABEL[palette] ?? palette}
            </span>
          </button>
          <button
            role="menuitem"
            onClick={pick(() => navigate(wechatWarn ? "/settings/wechat" : aiWarn ? "/settings/insights" : "/settings/account"))}
          >
            设置
            {wechatWarn ? (
              <span className="menu-value danger-text">微信已断连</span>
            ) : aiWarn ? (
              <span className="menu-value danger-text">模型即将废弃</span>
            ) : null}
          </button>
          <button role="menuitem" onClick={pick(() => navigate("/settings/sharing"))}>分享与公开</button>
          <button role="menuitem" onClick={pick(onImport)}>导入笔记</button>
          <button role="menuitem" onClick={pick(onExport)}>导出</button>
          <div className="menu-sep" />
          <button role="menuitem" onClick={pick(onLogout)}>退出登录</button>
        </div>
      )}
      <button className={"account-btn" + (open ? " open" : "")} aria-haspopup="menu" aria-expanded={open} onClick={onToggle}>
        <span className="avatar">{(user.name || user.email)[0].toUpperCase()}</span>
        <span className="user-name" title={user.email}>{user.name || user.email}</span>
        {(aiWarn || wechatWarn) && (
          <span
            className="dot dot-warn"
            title={
              wechatWarn
                ? `微信连接异常：${wechatWarn}`
                : "洞察使用的 Workers AI 模型即将废弃，请前往「设置 › 洞察与搜索」更换"
            }
          />
        )}
        <IconChevronDown size={14} className="account-caret" />
      </button>
    </div>
  );
}

const USAGE_REFRESH = 5 * 60_000;
const nf = new Intl.NumberFormat();
/** 构成条按用量从大到小，同一色相由深到浅 */
const SHADES = [
  "var(--accent)",
  "color-mix(in srgb, var(--accent) 62%, var(--surface))",
  "color-mix(in srgb, var(--accent) 38%, var(--surface))",
  "color-mix(in srgb, var(--accent) 22%, var(--surface))",
  "var(--border-strong)",
];

function ago(ms: number) {
  const min = Math.round(ms / 60_000);
  if (min < 1) return "刚刚";
  if (min < 60) return `${min} 分钟前`;
  return `${Math.round(min / 60)} 小时前`;
}

function formatMetricVal(value: number, unit: UsageMetric["unit"]): string {
  if (unit === "bytes") {
    if (value >= 1024 ** 3) return `${(value / 1024 ** 3).toFixed(value >= 10 * 1024 ** 3 ? 0 : 1)} GB`;
    if (value >= 1024 ** 2) return `${(value / 1024 ** 2).toFixed(1)} MB`;
    if (value >= 1024) return `${Math.round(value / 1024)} KB`;
    return `${value} B`;
  }
  if (unit === "gbSeconds") return `${nf.format(value)} GB-s`;
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(value >= 10_000_000 ? 0 : 1)}M`;
  if (value >= 100_000) return `${Math.round(value / 1_000)}k`;
  return nf.format(value);
}

function formatPct(ratio: number): string {
  const p = ratio * 100;
  if (p === 0) return "0%";
  if (p < 0.1) return "<0.1%";
  if (p < 1) return `${p.toFixed(1)}%`;
  return `${Math.round(p)}%`;
}

const USAGE_SHOW_ALL_KEY = "mote:usage-show-all";

/** 底部右侧：全平台 Cloudflare 免费配额圆环（显示最紧张的一项），点击展开分区明细（只给 admin）。 */
function UsageRing({ open, onToggle, rowRef, cardRef }: {
  open: boolean;
  onToggle: () => void;
  rowRef: React.RefObject<HTMLDivElement | null>;
  cardRef: React.RefObject<HTMLDivElement | null>;
}) {
  const [usage, setUsage] = useState<UsageSnapshot | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const [expanded, setExpanded] = useState<string | null>(null);
  const [showAll, setShowAll] = useState(() => {
    try {
      return localStorage.getItem(USAGE_SHOW_ALL_KEY) === "1";
    } catch {
      return false;
    }
  });
  const [pos, setPos] = useState({ left: 0, bottom: 0, origin: "100% 100%" });
  const btnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    const load = () => api.usage().then((r) => setUsage(r.usage), () => {});
    load();
    const t = setInterval(load, USAGE_REFRESH);
    return () => clearInterval(t);
  }, []);

  useLayoutEffect(() => {
    if (!open || !rowRef.current || !btnRef.current) return;
    const row = rowRef.current.getBoundingClientRect();
    const btn = btnRef.current.getBoundingClientRect();
    const left = Math.min(row.left, Math.max(12, window.innerWidth - 336));
    setPos({
      left,
      bottom: window.innerHeight - row.top + 8,
      origin: `${Math.max(16, btn.left + btn.width / 2 - left)}px 100%`,
    });
  }, [open, rowRef]);

  if (!usage) return null;

  const okMetrics = usage.metrics.filter((m) => m.status === "ok" && m.limit > 0);
  let hottest: UsageMetric | null = null;
  let maxRatio = 0;
  for (const m of okMetrics) {
    const ratio = m.used / m.limit;
    if (!hottest || ratio > maxRatio) {
      hottest = m;
      maxRatio = ratio;
    }
  }
  const pct = Math.round(maxRatio * 100);
  const level = maxRatio >= 0.95 ? "critical" : maxRatio >= 0.8 ? "high" : "";
  const r = 7;
  const len = 2 * Math.PI * r;
  const now = Date.now();
  const dayReset = usage.metrics.find((m) => m.period === "day" && m.resetAt)?.resetAt;
  const hours = dayReset ? Math.max(1, Math.ceil((dayReset - now) / 3_600_000)) : null;

  const visibleMetrics = usage.metrics.filter((m) => showAll || m.priority === "p0");
  const hiddenCount = usage.metrics.length - usage.metrics.filter((m) => m.priority === "p0").length;
  const sections: { period: UsageMetric["period"]; title: string; items: UsageMetric[] }[] = [
    {
      period: "day",
      title: hours ? `今日（UTC，${hours} 小时后重置）` : "今日（UTC）",
      items: visibleMetrics.filter((m) => m.period === "day"),
    },
    {
      period: "instant",
      title: "当前存储",
      items: visibleMetrics.filter((m) => m.period === "instant"),
    },
    {
      period: "month",
      title: "本月（近似）",
      items: visibleMetrics.filter((m) => m.period === "month"),
    },
  ].filter((s) => s.items.length > 0);

  async function refreshNow() {
    if (refreshing) return;
    setRefreshing(true);
    try {
      const r = await api.usage(true);
      if (r.usage) setUsage(r.usage);
    } catch {
      /* 忽略刷新错误，保留上次快照 */
    } finally {
      setRefreshing(false);
    }
  }

  function toggleShowAll() {
    const next = !showAll;
    setShowAll(next);
    try {
      localStorage.setItem(USAGE_SHOW_ALL_KEY, next ? "1" : "0");
    } catch {
      /* 忽略 */
    }
  }

  const ringTitle = hottest ? `资源用量 ${pct}%（${hottest.label}最紧张）` : "资源用量";

  return (
    <>
      <button
        ref={btnRef}
        className={"usage" + (level ? ` ${level}` : "") + (open ? " open" : "")}
        title={ringTitle}
        aria-label={ringTitle}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={onToggle}
      >
        <svg className="usage-ring" width="18" height="18" viewBox="0 0 18 18" aria-hidden>
          <circle cx="9" cy="9" r={r} className="track" />
          <circle cx="9" cy="9" r={r} className="fill" strokeDasharray={`${Math.min(maxRatio, 1) * len} ${len}`} transform="rotate(-90 9 9)" />
        </svg>
      </button>
      {createPortal(
        <div
          ref={cardRef}
          className={"usage-card usage-card-wide" + (open ? " open" : "") + (level ? ` ${level}` : "")}
          role="dialog"
          aria-label="资源用量"
          aria-hidden={!open}
          style={{ left: pos.left, bottom: pos.bottom, transformOrigin: pos.origin }}
        >
          <div className="usage-head usage-in">
            <b>资源用量</b>
            <span className="usage-head-meta">
              <span>{usage.plan === "paid" ? "Paid" : "Free"}</span>
              <button type="button" className="usage-action" disabled={refreshing} onClick={refreshNow}>
                {refreshing ? "刷新中…" : "刷新"}
              </button>
            </span>
          </div>
          {usage.partial && <div className="usage-note">部分数据集暂不可用，其余指标正常显示</div>}

          <div className="usage-sections usage-in d1">
            {sections.map((sec) => (
              <div key={sec.period} className="usage-sec">
                <div className="usage-sec-title">{sec.title}</div>
                {sec.items.map((m) => {
                  const ok = m.status === "ok";
                  const ratio = ok && m.limit > 0 ? m.used / m.limit : 0;
                  const rowLevel = !ok ? "" : ratio >= 0.95 ? "critical" : ratio >= 0.8 ? "high" : "";
                  const hasDetail = ok && (m.own !== undefined || (m.parts && m.parts.length > 0));
                  const isOpen = expanded === m.key;
                  const aiParts = m.key === "ai.neurons" && m.parts ? m.parts : null;
                  return (
                    <div key={m.key} className={"usage-row" + (rowLevel ? ` ${rowLevel}` : "")}>
                      <div
                        className={"usage-row-main" + (hasDetail ? " clickable" : "")}
                        title={!ok ? "该数据集暂不可用" : hasDetail ? "点击展开明细" : undefined}
                        onClick={hasDetail ? () => setExpanded((cur) => (cur === m.key ? null : m.key)) : undefined}
                      >
                        <span className="usage-row-label">{m.label}</span>
                        <span className="num">
                          {ok
                            ? `${formatMetricVal(m.used, m.unit)} / ${formatMetricVal(m.limit, m.unit)}`
                            : `— / ${formatMetricVal(m.limit, m.unit)}`}
                        </span>
                        <span className="usage-row-pct">{ok ? formatPct(ratio) : "—"}</span>
                      </div>
                      <div className="usage-track">
                        <div
                          className={"usage-fill" + (ratio > 0 ? " nonzero" : "")}
                          style={{ width: `${Math.min(ratio * 100, 100)}%` }}
                        />
                      </div>
                      {hasDetail && isOpen && (
                        <div className="usage-sub">
                          {aiParts && aiParts.length > 0 && (
                            <div className="usage-bar usage-bar-thin" aria-label="AI 用量构成">
                              {aiParts.map((p, i) => (
                                <span
                                  key={p.key}
                                  style={{ flexGrow: p.value, background: SHADES[Math.min(i, SHADES.length - 1)] }}
                                />
                              ))}
                            </div>
                          )}
                          {m.own !== undefined && (
                            <div className="usage-sub-line">
                              <span>其中 mote</span>
                              <span className="num">{formatMetricVal(m.own, m.unit)}</span>
                            </div>
                          )}
                          {m.parts?.map((p, i) => (
                            <div key={p.key} className="usage-sub-line">
                              <span>
                                {aiParts && (
                                  <span
                                    className="dot"
                                    style={{ background: SHADES[Math.min(i, SHADES.length - 1)] }}
                                  />
                                )}
                                {p.label}
                              </span>
                              <span className="num">{formatMetricVal(p.value, m.unit)}</span>
                            </div>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}
          </div>

          <div className="usage-foot usage-in d3">
            {hiddenCount > 0 && (
              <div>
                <button type="button" className="usage-action" onClick={toggleShowAll}>
                  {showAll ? "收起次要指标" : `显示全部（+${hiddenCount} 项）`}
                </button>
              </div>
            )}
            <div>
              账户合计 · 延迟约 5–15 分钟
              <span className="num">{ago(now - usage.updatedAt)}</span>
            </div>
          </div>
        </div>,
        document.body,
      )}
    </>
  );
}

interface Props {
  user: User;
  stats: Stats | null;
  tags: TagCount[];
  views: MemoView[];
  /** 当前选中的保存视图 */
  activeView: string | null;
  onSelectView: (id: string) => void;
  onSaveView: () => void;
  onRenameView: (view: MemoView) => void;
  onDeleteView: (view: MemoView) => void;
  onMoveView: (view: MemoView, dir: -1 | 1) => void;
  /** undefined：当前不在笔记列表页，任何标签都不高亮 */
  activeTag: string | null | undefined;
  /** 当前列表状态：null = 正常笔记，archived / trash = 归档 / 回收站 */
  state: MemoListState | null;
  onSelectState: (state: MemoListState | null) => void;
  memoCounts: { archived: number; trash: number } | null;
  view: "memos" | "insights" | "calendar" | "stats" | "attachments" | "views" | "review";
  unreadInsights: number;
  aiWarn?: boolean;
  wechatWarn?: string | null;
  onSelectAll: () => void;
  onSelectTag: (tag: string | null) => void;
  onRenameTag: (tag: string) => void;
  onDeleteTag: (tag: string) => void;
  onImport: () => void;
  onExport: () => void;
  onLogout: () => void;
  theme: string;
  onToggleTheme: () => void;
  palette: PalettePref;
  onCyclePalette: () => void;
}

export const Sidebar = memo(function Sidebar(props: Props) {
  const { stats, tags, views, activeView, onSelectView, onSaveView, onRenameView, onDeleteView, onMoveView, activeTag, state, onSelectState, memoCounts, view, unreadInsights, aiWarn, onSelectAll, onSelectTag, onRenameTag, onDeleteTag, theme, onToggleTheme } = props;
  const [tagFilter, setTagFilter] = useState("");
  const filteredTags = useMemo(() => {
    const q = tagFilter.trim().toLowerCase();
    return q ? tags.filter((t) => t.tag.toLowerCase().includes(q)) : tags;
  }, [tags, tagFilter]);
  const tree = useMemo(() => buildTree(filteredTags), [filteredTags]);
  // 内置视图不能排序：只对用户视图计算 first / last
  const userViews = useMemo(() => views.filter((v) => !v.builtin), [views]);
  return (
    <aside className="sidebar">
      <div className="sidebar-top">
        <div className="brand">
          <span className="brand-logo">
            <BrandMark size={14} />
          </span>
          <span>mote</span>
        </div>
        <button
          className="icon-btn"
          onClick={onToggleTheme}
          title={`主题：${THEME_LABEL[theme] ?? theme}`}
          aria-label={`切换主题，当前${THEME_LABEL[theme] ?? theme}`}
        >
          <ThemeIcon theme={theme} size={15} />
        </button>
      </div>

      {stats && (
        <button
          type="button"
          className={"stats-card" + (view === "stats" ? " active" : "")}
          onClick={() => navigate("/stats")}
          title="查看详细统计"
          aria-label="查看详细统计"
          aria-current={view === "stats" ? "page" : undefined}
        >
          <div className="stats-head">
            <div className="stats">
              <div><b>{stats.totals.memos}</b><span>笔记</span></div>
              <div><b>{stats.totals.tags}</b><span>标签</span></div>
              <div><b>{stats.totals.days}</b><span>天</span></div>
            </div>
            <span className="stats-card-arrow" aria-hidden="true">
              <IconChevronRight size={13} />
            </span>
          </div>
          <Heatmap data={stats.heatmap} />
        </button>
      )}

      <nav className="nav" aria-label="主导航">
        <div className={"nav-item" + (activeTag === null && !activeView && !state && view === "memos" ? " active" : "")} onClick={onSelectAll}>
          <span className="nav-icon"><IconNotes size={15} /></span> 全部笔记
        </div>
        <div className={"nav-item" + (view === "calendar" ? " active" : "")} onClick={() => navigate("/calendar")}>
          <span className="nav-icon"><IconCalendar size={15} /></span> 日历
        </div>
        <div className={"nav-item" + (view === "review" ? " active" : "")} onClick={() => navigate("/review")}>
          <span className="nav-icon"><IconHistory size={15} /></span> 回顾
        </div>
        <div className={"nav-item" + (view === "attachments" ? " active" : "")} onClick={() => navigate("/attachments")}>
          <span className="nav-icon"><IconImage size={15} /></span> 附件
        </div>
        <div className={"nav-item" + (view === "insights" ? " active" : "")} onClick={() => navigate("/insights")}>
          <span className="nav-icon"><IconSparkles size={15} /></span> 洞察
          {aiWarn && unreadInsights === 0 && (
            <span className="dot dot-warn nav-dot" title="当前洞察模型即将废弃，请前往设置更新" />
          )}
          {unreadInsights > 0 && <span className="new-badge">{unreadInsights} 新</span>}
        </div>
        <div className={"nav-item views-nav-item" + (view === "views" ? " active" : "")}>
          <button
            type="button"
            className="view-select"
            onClick={() => navigate("/views")}
            aria-current={view === "views" ? "page" : undefined}
          >
            <span className="nav-icon"><IconDiamond size={15} /></span>
            <span className="view-name">视图</span>
          </button>
          {view === "memos" && !state && (
            <button
              type="button"
              className="icon-btn views-nav-add"
              onClick={onSaveView}
              title="把当前标签 / 搜索 / 筛选保存为视图"
              aria-label="保存当前筛选为视图"
            >
              <IconPlus size={13} />
            </button>
          )}
        </div>
        {views.length > 0 && (
          <div className="views-sublist" aria-label="视图列表">
            {views.map((v) => (
              <ViewItem
                key={v.id}
                view={v}
                active={activeView === v.id}
                first={userViews[0]?.id === v.id}
                last={userViews[userViews.length - 1]?.id === v.id}
                onSelect={() => onSelectView(v.id)}
                onRename={() => onRenameView(v)}
                onDelete={() => onDeleteView(v)}
                onMove={(dir) => onMoveView(v, dir)}
              />
            ))}
          </div>
        )}
      </nav>

      <div className="section-title">全部标签</div>
      {tags.length > 8 && (
        <div className="tag-filter-wrap">
          <input
            className="tag-filter-input"
            value={tagFilter}
            placeholder="筛选标签…"
            aria-label="筛选标签"
            onChange={(e) => setTagFilter(e.target.value)}
          />
        </div>
      )}
      <ul className="tag-tree">
        {tree.length === 0 && (
          <li className="muted small empty-tags">
            {tagFilter.trim() ? "没有匹配的标签" : "在内容中输入 #标签 即可创建"}
          </li>
        )}
        {tree.map((n) => (
          <TagItem
            key={n.path}
            node={n}
            active={activeTag}
            onSelect={onSelectTag}
            onRename={onRenameTag}
            onDelete={onDeleteTag}
            depth={0}
            forceOpen={Boolean(tagFilter.trim())}
          />
        ))}
      </ul>

      <div className="sidebar-footer">
        <nav className="sidebar-utility" aria-label="收纳与公开主页">
          <button
            type="button"
            className={"utility-item" + (state === "archived" ? " active" : "")}
            onClick={() => onSelectState("archived")}
            title="归档"
          >
            <IconArchive size={13} />
            <span>归档</span>
            {(memoCounts?.archived ?? 0) > 0 && <span className="utility-count">{memoCounts!.archived}</span>}
          </button>
          <button
            type="button"
            className={"utility-item" + (state === "trash" ? " active" : "")}
            onClick={() => onSelectState("trash")}
            title="回收站"
          >
            <IconTrash size={13} />
            <span>回收站</span>
            {(memoCounts?.trash ?? 0) > 0 && <span className="utility-count">{memoCounts!.trash}</span>}
          </button>
          <a
            className="utility-item"
            href="/explore"
            title="访问公开主页（/explore）"
            onClick={(e) => {
              if (!e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey && e.button === 0) {
                e.preventDefault();
                navigate("/explore");
              }
            }}
          >
            <IconCompass size={13} />
            <span>漫游</span>
          </a>
        </nav>
        <SidebarBottom {...props} />
      </div>
    </aside>
  );
});
