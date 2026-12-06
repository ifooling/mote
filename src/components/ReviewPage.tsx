import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type Memo, type OnThisDayResult, type TagCount, type UploadImage } from "../api";
import { navigate } from "../router";
import { toast } from "../toast";
import { IconHistory, IconMenu, IconShuffle } from "./Icons";
import { MemoCard } from "./MemoCard";

type ReviewTab = "random" | "on-this-day";

interface Props {
  tags: TagCount[];
  onMenu: () => void;
  onChanged: () => void;
}

function formatMonthDay(mmdd: string) {
  const [m, d] = mmdd.split("-").map(Number);
  if (!m || !d) return mmdd;
  return `${m} 月 ${d} 日`;
}

export function ReviewPage({ tags, onMenu, onChanged }: Props) {
  const [tab, setTab] = useState<ReviewTab>("random");
  const [tag, setTag] = useState("");
  const [randomMemos, setRandomMemos] = useState<Memo[]>([]);
  const [totalEligible, setTotalEligible] = useState(0);
  const [randomLoading, setRandomLoading] = useState(true);
  const [otd, setOtd] = useState<OnThisDayResult | null>(null);
  const [otdLoading, setOtdLoading] = useState(false);
  const seenIdsRef = useRef<string[]>([]);

  const tagNames = useMemo(() => tags.map((t) => t.tag), [tags]);

  const loadRandom = useCallback(async (selectedTag: string, resetSeen = false) => {
    setRandomLoading(true);
    if (resetSeen) seenIdsRef.current = [];
    try {
      const r = await api.reviewRandom({
        tag: selectedTag || undefined,
        limit: 5,
        exclude: seenIdsRef.current.slice(-50),
      });
      setRandomMemos(r.memos);
      setTotalEligible(r.totalEligible);
      const nextSeen = [...seenIdsRef.current, ...r.memos.map((m) => m.id)];
      seenIdsRef.current = nextSeen.length > 50 ? nextSeen.slice(nextSeen.length - 50) : nextSeen;
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "加载随机回顾失败");
    } finally {
      setRandomLoading(false);
    }
  }, []);

  const loadOnThisDay = useCallback(async () => {
    setOtdLoading(true);
    try {
      setOtd(await api.reviewOnThisDay());
    } catch (e) {
      toast.error(e instanceof Error ? e.message : "加载那年今日失败");
    } finally {
      setOtdLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadRandom(tag, true);
  }, [tag, loadRandom]);

  useEffect(() => {
    if (tab === "on-this-day" && otd === null) void loadOnThisDay();
  }, [tab, otd, loadOnThisDay]);

  const replaceLocal = useCallback((memo: Memo) => {
    setRandomMemos((prev) => prev.map((m) => (m.id === memo.id ? memo : m)));
    setOtd((prev) =>
      prev
        ? {
            ...prev,
            years: prev.years.map((g) => ({
              ...g,
              memos: g.memos.map((m) => (m.id === memo.id ? memo : m)),
            })),
          }
        : prev,
    );
  }, []);

  const removeLocal = useCallback((id: string) => {
    setRandomMemos((prev) => prev.filter((m) => m.id !== id));
    setOtd((prev) =>
      prev
        ? {
            ...prev,
            total: Math.max(0, prev.total - 1),
            years: prev.years
              .map((g) => ({ ...g, memos: g.memos.filter((m) => m.id !== id) }))
              .filter((g) => g.memos.length > 0),
          }
        : prev,
    );
  }, []);

  const onUpdate = useCallback(
    async (id: string, content: string, images: UploadImage[] = []) => {
      const { memo } = await api.updateMemo(id, content, images);
      replaceLocal(memo);
      onChanged();
    },
    [replaceLocal, onChanged],
  );

  const onDelete = useCallback(
    async (id: string) => {
      await api.deleteMemo(id);
      removeLocal(id);
      onChanged();
    },
    [removeLocal, onChanged],
  );

  const onArchive = useCallback(
    async (id: string, archived: boolean) => {
      await api.archiveMemo(id, archived);
      if (archived) removeLocal(id);
      onChanged();
    },
    [removeLocal, onChanged],
  );

  const onRestore = useCallback(async () => {}, []);
  const onPurge = useCallback(async () => {}, []);

  const onDeleteAttachment = useCallback(
    async (_memoId: string, attachmentId: string) => {
      const { memo } = await api.deleteAttachment(attachmentId);
      if (memo) replaceLocal(memo);
      onChanged();
    },
    [replaceLocal, onChanged],
  );

  const onLabel = useCallback(
    async (id: string, label: string, value: boolean) => {
      const { memo } = await api.setLabel(id, label, value);
      replaceLocal(memo);
      onChanged();
    },
    [replaceLocal, onChanged],
  );

  const onVisibility = useCallback(
    async (id: string, visibility: "private" | "public") => {
      const { memo } = await api.setVisibility(id, visibility);
      replaceLocal(memo);
      onChanged();
    },
    [replaceLocal, onChanged],
  );

  const onPin = useCallback(
    async (id: string, pinned: boolean) => {
      const { memo } = await api.setPinned(id, pinned);
      replaceLocal(memo);
      onChanged();
    },
    [replaceLocal, onChanged],
  );

  return (
    <div className="review-page">
      <div className="topbar">
        <button className="icon-btn menu-toggle" onClick={onMenu} aria-label="菜单">
          <IconMenu size={17} />
        </button>
        <div className="title">回顾</div>
        <div className="segmented segmented-sm">
          <button
            type="button"
            className={tab === "random" ? "on" : ""}
            onClick={() => setTab("random")}
          >
            随机漫步
          </button>
          <button
            type="button"
            className={tab === "on-this-day" ? "on" : ""}
            onClick={() => setTab("on-this-day")}
          >
            那年今日
          </button>
        </div>
      </div>

      {tab === "random" ? (
        <>
          <div className="review-toolbar">
            <div className="review-toolbar-left">
              <select
                className="review-tag-select"
                value={tag}
                aria-label="按标签范围随机漫步"
                onChange={(e) => setTag(e.target.value)}
              >
                <option value="">全部笔记</option>
                {tags.map((t) => (
                  <option key={t.tag} value={t.tag}>
                    #{t.tag} ({t.count})
                  </option>
                ))}
              </select>
              {!randomLoading && totalEligible > 0 && (
                <span className="muted small">共 {totalEligible} 条可漫步</span>
              )}
            </div>
            <button
              type="button"
              className="btn btn-primary btn-sm"
              disabled={randomLoading}
              onClick={() => void loadRandom(tag, false)}
            >
              <IconShuffle size={14} />
              <span>{randomLoading ? "抽取中…" : "换一批"}</span>
            </button>
          </div>

          <div className="memo-list">
            {randomMemos.map((m) => (
              <div key={m.id} className="review-card-wrap">
                <MemoCard
                  memo={m}
                  collapsible={false}
                  tagOptions={tagNames}
                  onUpdate={onUpdate}
                  onDelete={onDelete}
                  onArchive={onArchive}
                  onRestore={onRestore}
                  onPurge={onPurge}
                  onDeleteAttachment={onDeleteAttachment}
                  onLabel={onLabel}
                  onVisibility={onVisibility}
                  onPin={onPin}
                />
                <div className="review-card-foot">
                  <button
                    type="button"
                    className="link-btn small"
                    onClick={() => navigate(`/?memo=${encodeURIComponent(m.id)}`)}
                  >
                    在时间线定位 →
                  </button>
                </div>
              </div>
            ))}
            {randomLoading && <div className="empty muted small">正在挑选笔记…</div>}
            {!randomLoading && randomMemos.length === 0 && (
              <div className="empty muted">
                {tag ? `标签 #${tag} 下还没有可回顾的笔记` : "还没有可回顾的笔记，去写几条吧"}
              </div>
            )}
          </div>
        </>
      ) : (
        <>
          <div className="review-toolbar">
            <div className="review-toolbar-left">
              <IconHistory size={15} />
              <strong>{otd ? formatMonthDay(otd.today) : "那年今日"}</strong>
              {otd && <span className="muted small">往年同日共 {otd.total} 条笔记</span>}
            </div>
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={otdLoading}
              onClick={() => void loadOnThisDay()}
            >
              刷新
            </button>
          </div>

          {otdLoading && <div className="empty muted small">正在翻找往年记忆…</div>}
          {!otdLoading && otd && otd.years.length === 0 && (
            <div className="empty muted">
              往年的 {formatMonthDay(otd.today)} 还没有留下笔记。
              <button type="button" className="link-btn" onClick={() => setTab("random")}>
                试试随机漫步
              </button>
            </div>
          )}
          {!otdLoading &&
            otd?.years.map((group) => (
              <section key={group.year} className="review-year-group">
                <div className="review-year-head">
                  <strong>{group.year} 年</strong>
                  <span className="muted small">
                    {group.yearsAgo} 年前 · {group.memos.length} 条
                  </span>
                </div>
                <div className="memo-list">
                  {group.memos.map((m) => (
                    <div key={m.id} className="review-card-wrap">
                      <MemoCard
                        memo={m}
                        collapsible={false}
                        tagOptions={tagNames}
                        onUpdate={onUpdate}
                        onDelete={onDelete}
                        onArchive={onArchive}
                        onRestore={onRestore}
                        onPurge={onPurge}
                        onDeleteAttachment={onDeleteAttachment}
                        onLabel={onLabel}
                        onVisibility={onVisibility}
                        onPin={onPin}
                      />
                      <div className="review-card-foot">
                        <button
                          type="button"
                          className="link-btn small"
                          onClick={() => navigate(`/?memo=${encodeURIComponent(m.id)}`)}
                        >
                          在时间线定位 →
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </section>
            ))}
        </>
      )}
    </div>
  );
}
