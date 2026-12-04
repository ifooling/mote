// 统计页的数据源：总数、来源分布、标签 Top、连续写作天数与近一年的活跃热力图。
// 只在“非回收站”范围内统计；归档笔记仍属于写作成果，所以计入并在归档数里单独说明。
import { Hono } from "hono";
import type { AppEnv } from "./env";
import { requireScope } from "./auth";

const DAY_MS = 24 * 3600 * 1000;
/** 统计页热力图：53 周，正好排满一年 */
const HEATMAP_WEEKS = 53;
const TOP_TAGS = 8;

interface TotalsRow {
  memos: number;
  archived: number;
  tags: number;
  days: number;
  chars: number;
}

interface DayRow {
  day: string;
  count: number;
}

interface SourceRow {
  source: string;
  count: number;
}

interface TagRow {
  tag: string;
  count: number;
}

interface AttachmentTotalsRow {
  image: number;
  voice: number;
  file: number;
  total: number;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** YYYY-MM-DD → UTC 毫秒（把日期当作无时区的日历日） */
function dayMs(key: string): number {
  const [y, m, d] = key.split("-").map(Number);
  return Date.UTC(y, m - 1, d);
}

function shiftDay(key: string, delta: number): string {
  return new Date(dayMs(key) + delta * DAY_MS).toISOString().slice(0, 10);
}

/** 当前连续 / 历史最长连续。今天还没写时，连续记录可以从昨天算起（与 GitHub 一致） */
function streaks(days: string[], today: string) {
  const set = new Set(days);
  let current = 0;
  let cursor = set.has(today) ? today : shiftDay(today, -1);
  while (set.has(cursor)) {
    current++;
    cursor = shiftDay(cursor, -1);
  }

  let longest = 0;
  let run = 0;
  let prev: string | null = null;
  for (const day of [...days].sort()) {
    run = prev && dayMs(day) - dayMs(prev) === DAY_MS ? run + 1 : 1;
    if (run > longest) longest = run;
    prev = day;
  }
  return { current, longest };
}

export const statistics = new Hono<AppEnv>();

statistics.get("/stats/detail", requireScope("memos:read"), async (c) => {
  const userId = c.get("user").id;
  const isToken = c.get("auth").kind === "token";
  // 与 /stats 一致：tz 传 Date#getTimezoneOffset()（分钟），限制在合法时区 [-840, 840] 内避免 Date 溢出
  const rawTz = Number(c.req.query("tz"));
  const tz = Number.isFinite(rawTz) && Math.abs(rawTz) <= 840 ? Math.trunc(rawTz) : 0;
  const offsetSec = -tz * 60;
  const priv = isToken ? " AND is_private = 0" : "";
  const privM = isToken ? " AND m.is_private = 0" : "";
  const privMM = isToken ? " AND mm.is_private = 0" : "";

  const [totalsRes, daysRes, sourcesRes, tagsRes, attachmentsRes] = await c.env.DB.batch([
    c.env.DB.prepare(
      `SELECT COUNT(*) AS memos,
              COALESCE(SUM(CASE WHEN archived_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS archived,
              (SELECT COUNT(DISTINCT t.tag) FROM memo_tags t JOIN memos mm ON mm.id = t.memo_id
                WHERE t.user_id = ?1 AND mm.deleted_at IS NULL${privMM}) AS tags,
              COUNT(DISTINCT date(created_at / 1000 + ?2, 'unixepoch')) AS days,
              COALESCE(SUM(LENGTH(content)), 0) AS chars
         FROM memos WHERE user_id = ?1 AND deleted_at IS NULL${priv}`,
    ).bind(userId, offsetSec),
    c.env.DB.prepare(
      `SELECT date(created_at / 1000 + ?2, 'unixepoch') AS day, COUNT(*) AS count
         FROM memos WHERE user_id = ?1 AND deleted_at IS NULL${priv} GROUP BY day ORDER BY day`,
    ).bind(userId, offsetSec),
    c.env.DB.prepare(
      `SELECT source, COUNT(*) AS count FROM memos
        WHERE user_id = ? AND deleted_at IS NULL${priv} GROUP BY source ORDER BY count DESC, source`,
    ).bind(userId),
    c.env.DB.prepare(
      `SELECT t.tag, COUNT(*) AS count FROM memo_tags t JOIN memos m ON m.id = t.memo_id
        WHERE t.user_id = ? AND m.deleted_at IS NULL${privM}
        GROUP BY t.tag ORDER BY count DESC, t.tag LIMIT ?`,
    ).bind(userId, TOP_TAGS),
    c.env.DB.prepare(
      `SELECT COALESCE(SUM(CASE WHEN a.kind = 'image' THEN 1 ELSE 0 END), 0) AS image,
              COALESCE(SUM(CASE WHEN a.kind = 'voice' THEN 1 ELSE 0 END), 0) AS voice,
              COALESCE(SUM(CASE WHEN a.kind NOT IN ('image', 'voice') THEN 1 ELSE 0 END), 0) AS file,
              COUNT(*) AS total
         FROM attachments a JOIN memos m ON m.id = a.memo_id
        WHERE a.user_id = ? AND m.deleted_at IS NULL${privM}`,
    ).bind(userId),
  ]);

  const totals = (totalsRes.results[0] as TotalsRow | undefined) ?? {
    memos: 0,
    archived: 0,
    tags: 0,
    days: 0,
    chars: 0,
  };
  const days = daysRes.results as DayRow[];
  const sources = sourcesRes.results as SourceRow[];
  const tags = tagsRes.results as TagRow[];
  const attachments = (attachmentsRes.results[0] as AttachmentTotalsRow | undefined) ?? {
    image: 0,
    voice: 0,
    file: 0,
    total: 0,
  };

  // 把“当前 UTC 时刻 + 本地偏移”解释成本地日历，得到用户那边的今天
  const nowLocal = new Date(Date.now() + offsetSec * 1000);
  const today = nowLocal.toISOString().slice(0, 10);
  const streak = streaks(
    days.map((d) => d.day),
    today,
  );

  // 近 12 个月（含本月）
  const months: { month: string; count: number }[] = [];
  const firstMonth = new Date(Date.UTC(nowLocal.getUTCFullYear(), nowLocal.getUTCMonth() - 11, 1));
  for (let i = 0; i < 12; i++) {
    const d = new Date(Date.UTC(firstMonth.getUTCFullYear(), firstMonth.getUTCMonth() + i, 1));
    months.push({ month: `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`, count: 0 });
  }
  const monthIndex = new Map(months.map((m, i) => [m.month, i] as const));
  for (const d of days) {
    const i = monthIndex.get(d.day.slice(0, 7));
    if (i !== undefined) months[i].count += d.count;
  }

  // 热力图按周对齐：最后一列结束于本周六，向前取满 53 周
  const endMs = Date.UTC(
    nowLocal.getUTCFullYear(),
    nowLocal.getUTCMonth(),
    nowLocal.getUTCDate() + (6 - nowLocal.getUTCDay()),
  );
  const startMs = endMs - (HEATMAP_WEEKS * 7 - 1) * DAY_MS;
  const heatmap = days.filter((d) => {
    const t = dayMs(d.day);
    return t >= startMs && t <= endMs;
  });

  return c.json({
    totals,
    sources,
    tags,
    streak: {
      ...streak,
      firstDay: days[0]?.day ?? null,
      lastDay: days[days.length - 1]?.day ?? null,
    },
    months,
    heatmap,
    attachments,
  });
});
