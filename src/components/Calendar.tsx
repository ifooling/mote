import { useMemo, type KeyboardEvent } from "react";
import type { MonthStats } from "../api";
import { heatLevel } from "../heat";
import { IconChevronLeft, IconChevronRight } from "./Icons";

const WEEKDAYS = ["日", "一", "二", "三", "四", "五", "六"];

const pad = (n: number) => String(n).padStart(2, "0");

/** YYYY-MM-DD */
export function toDayKey(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** YYYY-MM */
export function toMonthKey(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}`;
}

/** 某个月的默认选中日：本月选今天，其他月份选 1 号 */
export function defaultDayOfMonth(month: string): string {
  const today = new Date();
  return month === toMonthKey(today) ? toDayKey(today) : `${month}-01`;
}

export function weekdayName(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  return `周${WEEKDAYS[new Date(y, m - 1, d).getDay()]}`;
}

/** 当日标题：跨年时带上年份，免得看到「8 月 15 日」不知道是哪一年 */
export function formatDayLabel(day: string): string {
  const [y, m, d] = day.split("-").map(Number);
  const year = y === new Date().getFullYear() ? "" : `${y} 年 `;
  return `${year}${m} 月 ${d} 日`;
}

function shiftMonth(month: string, delta: number): string {
  const [y, m] = month.split("-").map(Number);
  return toMonthKey(new Date(y, m - 1 + delta, 1));
}

function shiftDay(day: string, delta: number): string {
  const [y, m, d] = day.split("-").map(Number);
  return toDayKey(new Date(y, m - 1, d + delta));
}

function monthLength(month: string): number {
  const [y, m] = month.split("-").map(Number);
  return new Date(y, m, 0).getDate();
}

interface Cell {
  day: string;
  date: number;
  count: number;
  current: boolean;
  today: boolean;
}

/** 月网格：补齐整周，一周从周日开始（与侧栏热力图一致） */
function buildCells(month: string, counts: Map<string, number>, today: string): Cell[] {
  const [year, mon] = month.split("-").map(Number);
  const first = new Date(year, mon - 1, 1);
  const last = new Date(year, mon, 0);
  const start = new Date(year, mon - 1, 1 - first.getDay());
  const end = new Date(year, mon - 1, last.getDate() + (6 - last.getDay()));
  const cells: Cell[] = [];
  for (const d = new Date(start); d <= end; d.setDate(d.getDate() + 1)) {
    const key = toDayKey(d);
    cells.push({
      day: key,
      date: d.getDate(),
      count: counts.get(key) ?? 0,
      current: key.slice(0, 7) === month,
      today: key === today,
    });
  }
  return cells;
}

interface Props {
  /** YYYY-MM */
  month: string;
  /** 该月的按天聚合；null = 加载中 */
  stats: MonthStats | null;
  /** YYYY-MM-DD */
  selected: string;
  onSelectDay: (day: string) => void;
  onMonthChange: (month: string) => void;
}

/**
 * 活动月视图：一格一天，底色表示当天的 memo 数量；点选某天由 Home 拉取当天时间线。
 * 侧栏热力图负责「最近 16 周」的概览，这里负责「这个月哪天写了什么」。
 */
export function MonthGrid({ month, stats, selected, onSelectDay, onMonthChange }: Props) {
  const today = toDayKey(new Date());
  const counts = useMemo(() => new Map((stats?.days ?? []).map((d) => [d.day, d.count] as const)), [stats]);
  const cells = useMemo(() => buildCells(month, counts, today), [month, counts, today]);
  const total = useMemo(() => (stats?.days ?? []).reduce((n, d) => n + d.count, 0), [stats]);
  const [year, mon] = month.split("-").map(Number);

  // 方向键在网格里移动焦点；移出网格（例如从 1 号往左）时直接切到相邻月份的当天
  function moveFocus(e: KeyboardEvent<HTMLDivElement>) {
    const origin = (e.target as HTMLElement).closest<HTMLElement>("[data-day]")?.dataset.day;
    if (!origin) return;
    let next: string;
    switch (e.key) {
      case "ArrowLeft":
        next = shiftDay(origin, -1);
        break;
      case "ArrowRight":
        next = shiftDay(origin, 1);
        break;
      case "ArrowUp":
        next = shiftDay(origin, -7);
        break;
      case "ArrowDown":
        next = shiftDay(origin, 7);
        break;
      case "Home":
        next = `${month}-01`;
        break;
      case "End":
        next = `${month}-${pad(monthLength(month))}`;
        break;
      default:
        return;
    }
    e.preventDefault();
    const target = e.currentTarget.querySelector<HTMLButtonElement>(`[data-day="${next}"]`);
    if (target) target.focus();
    else onSelectDay(next);
  }

  return (
    <section className="calendar-panel" aria-label={`${year} 年 ${mon} 月`} aria-busy={!stats}>
      <header className="calendar-head">
        <h2 className="calendar-title">
          {year} 年 {mon} 月
          {stats && <span className="small muted">共 {total} 条</span>}
        </h2>
        <div className="calendar-nav">
          <button className="icon-btn" onClick={() => onMonthChange(shiftMonth(month, -1))} aria-label="上个月">
            <IconChevronLeft size={15} />
          </button>
          <button className="btn btn-ghost btn-sm" onClick={() => onSelectDay(today)} aria-pressed={selected === today}>
            今天
          </button>
          <button className="icon-btn" onClick={() => onMonthChange(shiftMonth(month, 1))} aria-label="下个月">
            <IconChevronRight size={15} />
          </button>
        </div>
      </header>

      <div className="calendar-weekdays" aria-hidden="true">
        {WEEKDAYS.map((w) => (
          <span key={w}>{w}</span>
        ))}
      </div>

      <div className="calendar-grid" role="group" aria-label={`${year} 年 ${mon} 月`} onKeyDown={moveFocus}>
        {cells.map((c) => (
          <button
            key={c.day}
            type="button"
            data-day={c.day}
            tabIndex={c.day === selected ? 0 : -1}
            aria-label={`${formatDayLabel(c.day)} ${weekdayName(c.day)}，${c.count} 条`}
            aria-pressed={c.day === selected}
            aria-current={c.today ? "date" : undefined}
            className={`cal-cell l${heatLevel(c.count)}${c.current ? "" : " outside"}${c.today ? " today" : ""}${
              c.day === selected ? " selected" : ""
            }`}
            onClick={() => onSelectDay(c.day)}
          >
            <span className="cal-num">{c.date}</span>
            {c.count > 0 && (
              <span className="cal-count">
                {c.count}
                <span className="cal-unit"> 条</span>
              </span>
            )}
          </button>
        ))}
      </div>

      <div className="calendar-summary">
        {stats ? (
          <>
            <span>活跃 {stats.days.length} 天</span>
            <span className="calendar-legend" aria-hidden="true">
              少
              <i className="l1" />
              <i className="l2" />
              <i className="l3" />
              <i className="l4" />
              多
            </span>
          </>
        ) : (
          <span>加载中…</span>
        )}
      </div>
    </section>
  );
}
