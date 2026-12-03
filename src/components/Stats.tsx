import { useEffect, useMemo, useState } from "react";
import { api, type StatsDetail } from "../api";
import { heatLevel } from "../heat";
import { navigate } from "../router";
import { IconChart, IconGlobe, IconMenu } from "./Icons";
import { SourceGlyph } from "./SourceIcon";

const nf = new Intl.NumberFormat();
const HEATMAP_WEEKS = 53;

const SOURCE_NAMES: Record<string, string> = {
  web: "网页",
  wechat: "微信",
  cli: "命令行",
  api: "API",
  mcp: "AI 助手",
};

const pad = (n: number) => String(n).padStart(2, "0");

function dayKey(d: Date): string {
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 2025.03.01：紧凑且不依赖 locale */
function dayLabel(day: string): string {
  const [y, m, d] = day.split("-");
  return `${y}.${m}.${d}`;
}

function monthLabel(month: string): string {
  return `${Number(month.slice(5, 7))} 月`;
}

/** 字数用中文习惯的万 / 亿，避免统计卡里出现一长串数字 */
function compact(n: number): string {
  if (n >= 100_000_000) return `${(n / 100_000_000).toFixed(1).replace(/\.0$/, "")} 亿`;
  if (n >= 10_000) return `${(n / 10_000).toFixed(1).replace(/\.0$/, "")} 万`;
  return nf.format(n);
}

function sharePercent(count: number, total: number): string {
  if (!total) return "0%";
  const pct = (count / total) * 100;
  return pct > 0 && pct < 1 ? "<1%" : `${Math.round(pct)}%`;
}

/** 点击标签回到笔记列表并带上标签筛选（与正文里的 #标签 链接一致） */
function openTag(tag: string) {
  navigate(`/#tag=${encodeURIComponent(tag)}`);
  dispatchEvent(new HashChangeEvent("hashchange"));
}

function YearHeatmap({ days }: { days: StatsDetail["heatmap"] }) {
  const cells = useMemo(() => {
    const counts = new Map(days.map((d) => [d.day, d.count]));
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    // 以周为列，最后一列结束于本周六；向前取满 53 周
    const end = new Date(today);
    end.setDate(end.getDate() + (6 - end.getDay()));
    const out: { day: string; count: number; future: boolean }[] = [];
    for (let i = HEATMAP_WEEKS * 7 - 1; i >= 0; i--) {
      const d = new Date(end);
      d.setDate(end.getDate() - i);
      const key = dayKey(d);
      out.push({ day: key, count: counts.get(key) ?? 0, future: d > today });
    }
    return out;
  }, [days]);

  return (
    <div className="year-heat-scroll">
      <div className="year-heat-grid" role="img" aria-label="最近一年写作热力图">
        {cells.map((c) => (
          <span
            key={c.day}
            className={`heat-cell l${heatLevel(c.count)}${c.future ? " future" : ""}`}
            title={`${c.day} · ${c.count} 条`}
          />
        ))}
      </div>
    </div>
  );
}

interface Props {
  onMenu: () => void;
}

/** 统计页：/stats。展示全部非回收站笔记（归档也计入） */
export function StatsPage({ onMenu }: Props) {
  const [data, setData] = useState<StatsDetail | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    api.statsDetail().then(
      (r) => {
        if (alive) setData(r);
      },
      (e) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      },
    );
    return () => {
      alive = false;
    };
  }, []);

  const sourceTotal = data?.sources.reduce((n, s) => n + s.count, 0) ?? 0;
  const tagMax = data?.tags[0]?.count ?? 0;
  const monthMax = data ? Math.max(1, ...data.months.map((m) => m.count)) : 1;

  return (
    <>
      <div className="topbar">
        <button className="icon-btn menu-toggle" onClick={onMenu} aria-label="菜单">
          <IconMenu size={17} />
        </button>
        <div className="title">统计</div>
        <span className="muted small stat-scope">不含回收站</span>
      </div>

      {error ? (
        <div className="form-error">{error}</div>
      ) : !data ? (
        <div className="empty muted small">加载中…</div>
      ) : data.totals.memos === 0 ? (
        <div className="placeholder-card">
          <div className="placeholder-icon">
            <IconChart size={20} />
          </div>
          <h3>还没有可统计的内容</h3>
          <p className="muted">写下第一条 memo 后，这里会出现总数、来源分布、标签 Top 和连续写作天数。</p>
          <div className="placeholder-actions">
            <button className="btn btn-primary btn-sm" onClick={() => navigate("/")}>
              去写一条
            </button>
          </div>
        </div>
      ) : (
        <div className="stats-page">
          <section className="stat-cards" aria-label="总览">
            <div className="stat-card">
              <span className="stat-label">笔记总数</span>
              <b className="stat-value">{nf.format(data.totals.memos)}</b>
              <span className="stat-sub">
                {data.totals.archived > 0 ? `含归档 ${nf.format(data.totals.archived)} 条` : "全部在时间线里"}
              </span>
            </div>
            <div className="stat-card">
              <span className="stat-label">写作天数</span>
              <b className="stat-value">
                {nf.format(data.totals.days)}
                <i>天</i>
              </b>
              <span className="stat-sub">
                {data.streak.firstDay ? `从 ${dayLabel(data.streak.firstDay)} 开始` : "还没有记录"}
              </span>
            </div>
            <div className="stat-card accent">
              <span className="stat-label">当前连续</span>
              <b className="stat-value">
                {nf.format(data.streak.current)}
                <i>天</i>
              </b>
              <span className="stat-sub">历史最长 {nf.format(data.streak.longest)} 天</span>
            </div>
            <div className="stat-card">
              <span className="stat-label">附件</span>
              <b className="stat-value">{nf.format(data.attachments.total)}</b>
              <span className="stat-sub">
                图片 {nf.format(data.attachments.image)} · 语音 {nf.format(data.attachments.voice)}
                {data.attachments.file > 0 && <> · 文件 {nf.format(data.attachments.file)}</>}
              </span>
            </div>
          </section>

          <div className="stat-footnote muted small">
            <span>{nf.format(data.totals.tags)} 个标签</span>
            <span>约 {compact(data.totals.chars)} 字</span>
            {data.streak.lastDay && <span>最近记录 {dayLabel(data.streak.lastDay)}</span>}
          </div>

          <section className="stat-panel" aria-label="写作热力图">
            <div className="stat-panel-head">
              <div>
                <h3>写作热力图</h3>
                <p className="muted small">最近 53 周，每格一天；颜色越深，当天写得越多。</p>
              </div>
              <span className="stat-legend muted small" aria-hidden="true">
                少
                <i className="l1" />
                <i className="l2" />
                <i className="l3" />
                <i className="l4" />
                多
              </span>
            </div>
            <YearHeatmap days={data.heatmap} />
            <div className="stat-panel-foot muted small">
              <span>{data.heatmap.length > 0 ? `${data.heatmap.length} 天有记录` : "最近一年没有记录"}</span>
              <span>{nf.format(data.heatmap.reduce((n, d) => n + d.count, 0))} 条</span>
            </div>
          </section>

          <section className="stat-panel" aria-label="近 12 个月">
            <div className="stat-panel-head">
              <div>
                <h3>近 12 个月</h3>
                <p className="muted small">按月汇总的写作量。</p>
              </div>
            </div>
            <div className="stat-months">
              {data.months.map((m) => {
                const h = Math.round((m.count / monthMax) * 100);
                return (
                  <div key={m.month} className="stat-month" title={`${m.month} · ${m.count} 条`}>
                    <span className="stat-month-count">{m.count > 0 ? m.count : ""}</span>
                    <span className="stat-month-track">
                      <i style={{ height: `${Math.max(m.count > 0 ? 6 : 0, h)}%` }} />
                    </span>
                    <span className="stat-month-label">{monthLabel(m.month)}</span>
                  </div>
                );
              })}
            </div>
          </section>

          <div className="stat-split">
            <section className="stat-panel" aria-label="来源分布">
              <div className="stat-panel-head">
                <div>
                  <h3>来源分布</h3>
                  <p className="muted small">这些 memo 是从哪里写进来的。</p>
                </div>
              </div>
              {data.sources.length === 0 ? (
                <div className="muted small">还没有来源数据</div>
              ) : (
                <div className="stat-source-list">
                  {data.sources.map((s) => (
                    <div key={s.source} className="stat-source-row">
                      <span className="stat-source-icon">
                        {s.source === "web" ? <IconGlobe size={14} /> : <SourceGlyph source={s.source} />}
                      </span>
                      <span className="stat-source-name">{SOURCE_NAMES[s.source] ?? s.source}</span>
                      <span className="stat-track">
                        <i style={{ width: `${Math.round((s.count / sourceTotal) * 100)}%` }} />
                      </span>
                      <span className="stat-source-count">{nf.format(s.count)}</span>
                      <span className="stat-source-share">{sharePercent(s.count, sourceTotal)}</span>
                    </div>
                  ))}
                </div>
              )}
            </section>

            <section className="stat-panel" aria-label="标签 Top">
              <div className="stat-panel-head">
                <div>
                  <h3>标签 Top</h3>
                  <p className="muted small">点击标签查看对应的 memo。</p>
                </div>
              </div>
              {data.tags.length === 0 ? (
                <div className="muted small">还没有标签，在正文里输入 #标签 即可创建。</div>
              ) : (
                <div className="stat-tag-list">
                  {data.tags.map((t, i) => (
                    <button key={t.tag} className="stat-tag-row" onClick={() => openTag(t.tag)} title={`查看 #${t.tag}`}>
                      <span className="stat-tag-rank">{i + 1}</span>
                      <span className="stat-tag-name">#{t.tag}</span>
                      <span className="stat-track">
                        <i style={{ width: `${Math.round((t.count / tagMax) * 100)}%` }} />
                      </span>
                      <span className="stat-tag-count">{t.count}</span>
                    </button>
                  ))}
                </div>
              )}
            </section>
          </div>
        </div>
      )}
    </>
  );
}
