import { useEffect, useState, type FormEvent, type ReactNode } from "react";
import { api, ApiError, type PublicMemo, type PublicShareState, type ShareMeta, type SiteSettings, type TagCount } from "../api";
import { useTheme } from "../theme";
import { PublicMemoCard } from "./PublicMemoCard";
import { BrandMark, IconArrowLeft, ThemeIcon } from "./Icons";

function readTagFromHash(): string | null {
  const m = location.hash.match(/^#tag=(.+)$/);
  return m ? decodeURIComponent(m[1]) : null;
}

function formatDate(ts: number | null) {
  if (!ts) return "—";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function useMeta(title: string, description?: string, noIndex = false) {
  useEffect(() => {
    document.title = title;
    if (description !== undefined) {
      let el = document.querySelector('meta[name="description"]') as HTMLMetaElement | null;
      if (!el) {
        el = document.createElement("meta");
        el.name = "description";
        document.head.appendChild(el);
      }
      el.content = description;
    }
    if (!noIndex) return;
    const robots = document.createElement("meta");
    robots.name = "robots";
    robots.content = "noindex";
    document.head.appendChild(robots);
    return () => robots.remove();
  }, [title, description, noIndex]);
}

function excerpt(content: string, max = 140) {
  const text = content
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_`~|-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? text.slice(0, max) + "…" : text;
}

function PublicShell({ site, children }: { site: SiteSettings | null; children: ReactNode }) {
  const { theme, toggle } = useTheme();
  const label = theme === "dark" ? "暗色" : theme === "light" ? "亮色" : "跟随系统";
  return (
    <div className="public-page">
      <header className="public-header">
        <a className="public-brand" href="/explore">
          <span className="brand-logo">
            <BrandMark size={14} />
          </span>
          <span>{site?.title || "yaf"}</span>
        </a>
        <div className="public-head-actions">
          <button className="icon-btn" onClick={toggle} title={`主题：${label}`} aria-label={`切换主题，当前${label}`}>
            <ThemeIcon theme={theme} size={15} />
          </button>
          <a className="btn btn-ghost btn-sm" href="/">
            登录
          </a>
        </div>
      </header>
      <main className="public-main">{children}</main>
      <footer className="public-footer">
        由 <a href="/">yaf</a> 提供
      </footer>
    </div>
  );
}

export function PublicExplore() {
  const [site, setSite] = useState<SiteSettings | null>(null);
  const [memos, setMemos] = useState<PublicMemo[]>([]);
  const [tags, setTags] = useState<TagCount[]>([]);
  const [tag, setTag] = useState<string | null>(readTagFromHash);
  const [cursor, setCursor] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [moreLoading, setMoreLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useMeta(site ? `${site.title} · 公开笔记` : "公开笔记", site?.description);

  useEffect(() => {
    const onHash = () => setTag(readTagFromHash());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    setError(null);
    setMemos([]);
    setCursor(null);
    (async () => {
      try {
        const info = await api.publicSite();
        if (!alive) return;
        setSite(info);
        if (!info.enabled) return;
        const r = await api.publicExplore({ tag: tag ?? undefined });
        if (!alive) return;
        setSite(r.site);
        setMemos(r.memos);
        setTags(r.tags);
        setCursor(r.nextCursor);
      } catch (e) {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (alive) setLoading(false);
      }
    })();
    return () => {
      alive = false;
    };
  }, [tag]);

  function selectTag(next: string | null) {
    if (next) location.hash = `tag=${encodeURIComponent(next)}`;
    else history.replaceState(null, "", location.pathname + location.search);
    setTag(next);
  }

  async function loadMore() {
    if (!cursor || loading || moreLoading) return;
    setMoreLoading(true);
    try {
      const r = await api.publicExplore({ tag: tag ?? undefined, cursor });
      setMemos((prev) => [...prev, ...r.memos]);
      setCursor(r.nextCursor);
      setTags(r.tags);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setMoreLoading(false);
    }
  }

  if (!site && loading) {
    return (
      <PublicShell site={null}>
        <div className="public-status muted">加载中…</div>
      </PublicShell>
    );
  }

  if (!site) {
    return (
      <PublicShell site={null}>
        <div className="public-status">
          <h1>加载失败</h1>
          {error && <p className="muted">{error}</p>}
        </div>
      </PublicShell>
    );
  }

  if (site && !site.enabled) {
    return (
      <PublicShell site={site}>
        <div className="public-status">
          <h1>公开主页未开启</h1>
          <p className="muted">站点主人还没有把笔记公开到这里。</p>
        </div>
      </PublicShell>
    );
  }

  return (
    <PublicShell site={site}>
      <section className="public-hero">
        <h1>{site?.title || "yaf"}</h1>
        {site?.description && <p>{site.description}</p>}
        <div className="public-count muted small">
          {loading ? "加载中…" : `${memos.length} 条公开笔记${cursor ? "（还有更多）" : ""}`}
        </div>
      </section>

      {tags.length > 0 && (
        <nav className="public-tag-bar" aria-label="标签筛选">
          <button className={"public-tag" + (tag === null ? " active" : "")} onClick={() => selectTag(null)}>
            全部
          </button>
          {tags.map((t) => (
            <button
              key={t.tag}
              className={"public-tag" + (tag === t.tag ? " active" : "")}
              onClick={() => selectTag(t.tag)}
            >
              #{t.tag}
              <span>{t.count}</span>
            </button>
          ))}
        </nav>
      )}

      {error && (
        <div className="public-status">
          <h1>加载失败</h1>
          <p className="muted">{error}</p>
        </div>
      )}

      <div className="memo-list public-memo-list">
        {memos.map((m) => (
          <PublicMemoCard key={m.id} memo={m} onTag={selectTag} permalink />
        ))}
        {!loading && !error && memos.length === 0 && (
          <div className="empty muted">{tag ? "这个标签下还没有公开笔记" : "还没有公开笔记"}</div>
        )}
        {loading && <div className="empty muted small">加载中…</div>}
        {cursor && !loading && (
          <button className="btn btn-ghost public-more" onClick={loadMore} disabled={moreLoading}>
            {moreLoading ? "加载中…" : "加载更多"}
          </button>
        )}
      </div>
    </PublicShell>
  );
}

export function PublicMemoPage({ id }: { id: string }) {
  const [site, setSite] = useState<SiteSettings | null>(null);
  const [memo, setMemo] = useState<PublicMemo | null>(null);
  const [status, setStatus] = useState<"loading" | "ok" | "missing" | "error">("loading");
  const [error, setError] = useState<string | null>(null);

  useMeta(memo ? `${excerpt(memo.content, 40) || "公开笔记"} · ${site?.title || "yaf"}` : "公开笔记", memo ? excerpt(memo.content) : undefined);

  useEffect(() => {
    let alive = true;
    setStatus("loading");
    api
      .publicMemo(id)
      .then((r) => {
        if (!alive) return;
        setSite(r.site);
        setMemo(r.memo);
        setStatus("ok");
      })
      .catch((e) => {
        if (!alive) return;
        if (e instanceof ApiError && e.status === 404) setStatus("missing");
        else {
          setStatus("error");
          setError(e instanceof Error ? e.message : String(e));
        }
      });
    return () => {
      alive = false;
    };
  }, [id]);

  if (status === "loading") {
    return (
      <PublicShell site={site}>
        <div className="public-status muted">加载中…</div>
      </PublicShell>
    );
  }
  if (status !== "ok" || !memo) {
    return (
      <PublicShell site={site}>
        <div className="public-status">
          <h1>{status === "missing" ? "笔记不存在或未公开" : "加载失败"}</h1>
          {error && <p className="muted">{error}</p>}
          <a className="btn btn-ghost" href="/explore">
            返回公开主页
          </a>
        </div>
      </PublicShell>
    );
  }

  return (
    <PublicShell site={site}>
      <a className="public-back" href="/explore">
        <IconArrowLeft size={14} /> 公开主页
      </a>
      <PublicMemoCard memo={memo} />
    </PublicShell>
  );
}

type ShareView =
  | { kind: "loading" }
  | { kind: "password"; share: ShareMeta; authorName: string; memoCreatedAt: number | null }
  | { kind: "ok"; share: ShareMeta; memo: PublicMemo }
  | { kind: "expired" }
  | { kind: "invalid" }
  | { kind: "updating" }
  | { kind: "error"; message: string };

export function SharePage({ token }: { token: string }) {
  const [view, setView] = useState<ShareView>({ kind: "loading" });
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useMeta(
    view.kind === "ok" ? `分享 · ${view.memo.authorName}` : "分享链接 · yaf",
    view.kind === "ok" ? excerpt(view.memo.content) : undefined,
    true,
  );

  useEffect(() => {
    let alive = true;
    setView({ kind: "loading" });
    setError(null);
    setPassword("");
    api
      .publicShare(token)
      .then((r: PublicShareState) => {
        if (!alive) return;
        if (r.status === "ok") setView({ kind: "ok", share: r.share, memo: r.memo });
        else setView({ kind: "password", share: r.share, authorName: r.authorName, memoCreatedAt: r.memoCreatedAt });
      })
      .catch((e) => {
        if (!alive) return;
        if (e instanceof ApiError) {
          if (e.status === 410) return setView({ kind: "expired" });
          if (e.status === 409) return setView({ kind: "updating" });
          if (e.status === 404) return setView({ kind: "invalid" });
        }
        setView({ kind: "error", message: e instanceof Error ? e.message : String(e) });
      });
    return () => {
      alive = false;
    };
  }, [token]);

  async function unlock(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const r = await api.unlockShare(token, password);
      setView({ kind: "ok", share: r.share, memo: r.memo });
      setPassword("");
    } catch (err) {
      if (err instanceof ApiError) {
        if (err.status === 410) return setView({ kind: "expired" });
        if (err.status === 409) return setView({ kind: "updating" });
        if (err.status === 404) return setView({ kind: "invalid" });
      }
      if (err instanceof ApiError && err.status === 429) {
        const wait = err.retryAfter ? `（约 ${Math.ceil(err.retryAfter / 60)} 分钟）` : "";
        setError(`${err.message}${wait}`);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setBusy(false);
    }
  }

  async function lock() {
    if (view.kind !== "ok") return;
    await api.lockShare(token).catch(() => {});
    setView({
      kind: "password",
      share: view.share,
      authorName: view.memo.authorName,
      memoCreatedAt: view.memo.createdAt,
    });
  }

  return (
    <PublicShell site={null}>
      <div className="share-page">
        {view.kind === "loading" && <div className="public-status muted">加载中…</div>}

        {view.kind === "invalid" && (
          <div className="public-status">
            <h1>链接无效或已失效</h1>
            <p className="muted">链接可能已被撤回，或者地址不完整。</p>
          </div>
        )}

        {view.kind === "expired" && (
          <div className="public-status">
            <h1>这个链接已过期</h1>
            <p className="muted">请让分享者重新生成一个链接。</p>
          </div>
        )}

        {view.kind === "updating" && (
          <div className="public-status">
            <h1>内容更新中</h1>
            <p className="muted">分享者刚编辑了这条笔记，正在重新检查内容，请稍后再刷新。</p>
          </div>
        )}

        {view.kind === "error" && (
          <div className="public-status">
            <h1>加载失败</h1>
            <p className="muted">{view.message}</p>
          </div>
        )}

        {view.kind === "password" && (
          <div className="share-card">
            <div className="share-kicker">分享自 {view.authorName}</div>
            <h1>此链接需要密码</h1>
            <p className="muted small">
              {formatDate(view.memoCreatedAt)} · 输入分享者提供的密码后查看
            </p>
            <form className="share-unlock" onSubmit={unlock}>
              <label>
                <span>密码</span>
                <input
                  type="password"
                  autoFocus
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  autoComplete="off"
                  placeholder="请输入分享密码"
                />
              </label>
              <button className="btn btn-primary btn-block" disabled={busy || !password}>
                {busy ? "验证中…" : "查看笔记"}
              </button>
              {error && (
                <div className="form-error" role="alert" aria-live="polite">
                  {error}
                </div>
              )}
            </form>
          </div>
        )}

        {view.kind === "ok" && (
          <>
            <div className="share-kicker">
              分享自 {view.memo.authorName}
              {view.share.hasPassword && (
                <button className="btn btn-ghost btn-sm" onClick={lock}>
                  锁定
                </button>
              )}
            </div>
            <PublicMemoCard memo={view.memo} shareId={view.share.id} showAuthor={false} />
          </>
        )}
      </div>
    </PublicShell>
  );
}

function safeDecode(value: string) {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export function PublicApp({ path }: { path: string }) {
  if (path === "/explore" || path === "/explore/") return <PublicExplore />;
  if (path.startsWith("/m/")) return <PublicMemoPage id={safeDecode(path.slice(3))} />;
  if (path.startsWith("/s/")) return <SharePage token={safeDecode(path.slice(3))} />;
  return (
    <PublicShell site={null}>
      <div className="public-status">
        <h1>页面不存在</h1>
        <a className="btn btn-ghost" href="/explore">
          返回公开主页
        </a>
      </div>
    </PublicShell>
  );
}
