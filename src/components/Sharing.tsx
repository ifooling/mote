import { useEffect, useState, type KeyboardEvent, type ReactNode } from "react";
import { api, type Memo, type OwnerShare, type SiteSettings, type User } from "../api";
import { confirmDialog, promptDialog } from "./ConfirmDialog";
import { SaveBar, SaveError, SaveStatus, useSaveState } from "./SaveState";

function formatDate(ts: number | null) {
  if (!ts) return "—";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function errorText(e: unknown) {
  return e instanceof Error ? e.message : String(e);
}

function Panel({
  title,
  desc,
  actions,
  children,
}: {
  title: string;
  desc?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <section className="card">
      <header className="card-head">
        <div>
          <h3>{title}</h3>
          {desc && <p className="muted small">{desc}</p>}
        </div>
        {actions}
      </header>
      {children}
    </section>
  );
}

function CopyButton({ text }: { text: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-ghost btn-sm"
      onClick={async () => {
        await navigator.clipboard.writeText(text);
        setDone(true);
        setTimeout(() => setDone(false), 1500);
      }}
    >
      {done ? "已复制" : "复制"}
    </button>
  );
}

function excerpt(content: string, max = 90) {
  const text = content
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_`~|-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? text.slice(0, max) + "…" : text || "（无正文）";
}

/** 未保存的标题/简介先存在当前标签页，切到别处再回来不会丢（按用户分开，避免切账号串草稿） */
const SITE_INFO_DRAFT_PREFIX = "mote:site-info-draft:";

function readDraft(userId: string): { title: string; description: string } | null {
  try {
    const raw = sessionStorage.getItem(SITE_INFO_DRAFT_PREFIX + userId);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { title?: unknown; description?: unknown };
    if (typeof parsed.title !== "string" || typeof parsed.description !== "string") return null;
    return { title: parsed.title, description: parsed.description };
  } catch {
    return null;
  }
}

function writeDraft(userId: string, draft: { title: string; description: string } | null) {
  try {
    const key = SITE_INFO_DRAFT_PREFIX + userId;
    if (draft) sessionStorage.setItem(key, JSON.stringify(draft));
    else sessionStorage.removeItem(key);
  } catch {
    // 隐私模式下 sessionStorage 不可用：只是少了一层草稿保护
  }
}

export function SharingSection({ user }: { user: User }) {
  const [settings, setSettings] = useState<SiteSettings | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const editable = canEdit && user.role === "admin";
  const [form, setForm] = useState<SiteSettings>({ enabled: false, title: "mote", description: "" });
  const [loadError, setLoadError] = useState<string | null>(null);
  const [publicMemos, setPublicMemos] = useState<Memo[] | null>(null);
  const [shares, setShares] = useState<OwnerShare[] | null>(null);
  const [defaultVisibility, setDefaultVisibility] = useState<"private" | "public">("private");

  const defaultState = useSaveState(); // 默认可见性：即时保存
  const siteState = useSaveState(); // 公开主页开关：即时保存
  const infoState = useSaveState(); // 标题与简介：显式保存
  const memoState = useSaveState(); // 公开笔记列表动作
  const shareState = useSaveState(); // 分享链接动作

  function loadSettings() {
    api
      .publicSettings()
      .then((r) => {
        setSettings(r.settings);
        setCanEdit(r.canEdit);
        const draft = r.canEdit ? readDraft(user.id) : null;
        setForm(draft ? { ...r.settings, ...draft } : r.settings);
      })
      .catch((e) => setLoadError(errorText(e)));
  }

  function loadPublicMemos() {
    api
      .listMemos({ visibility: "public", limit: 100 })
      .then((r) => setPublicMemos(r.memos))
      .catch((e) => memoState.fail(errorText(e)));
  }

  function loadShares() {
    api
      .listShares()
      .then((r) => setShares(r.shares))
      .catch((e) => shareState.fail(errorText(e)));
  }

  function loadDefaultVisibility() {
    api
      .defaultVisibility()
      .then((r) => setDefaultVisibility(r.defaultVisibility))
      .catch((e) => defaultState.fail(errorText(e)));
  }

  useEffect(() => {
    loadSettings();
    loadPublicMemos();
    loadShares();
    loadDefaultVisibility();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // 标题/简介是显式保存：改过的内容先落在 sessionStorage，切走再回来还在
  useEffect(() => {
    if (!settings || !editable) return;
    if (form.title === settings.title && form.description === settings.description) writeDraft(user.id, null);
    else writeDraft(user.id, { title: form.title, description: form.description });
  }, [form, settings, editable, user.id]);

  const infoDirty = Boolean(
    settings && editable && (form.title !== settings.title || form.description !== settings.description),
  );

  /** 标题/简介也支持 Ctrl / ⌘ + Enter 提交（textarea 里 Enter 仍是换行） */
  function infoKeyDown(e: KeyboardEvent<HTMLElement>) {
    if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
      e.preventDefault();
      void saveSiteInfo();
    }
  }

  /** 单值单选：点了就保存，无需确认（公开主页没开时本来也不会外泄） */
  async function changeDefaultVisibility(next: "private" | "public") {
    if (next === defaultVisibility || defaultState.busy) return;
    const prev = defaultVisibility;
    setDefaultVisibility(next);
    const r = await defaultState.run(() => api.saveDefaultVisibility(next), {
      savedText:
        next === "public" && !settings?.enabled
          ? "已生效 · 公开主页未开启，暂时不对外可见"
          : "已生效",
    });
    if (!r) setDefaultVisibility(prev);
    else setDefaultVisibility(r.defaultVisibility);
  }

  /** 公开主页开关：单值即时保存；关闭会让所有公开笔记立刻对外不可见，所以要确认 */
  async function toggleSite(next: boolean) {
    if (!editable || !settings || siteState.busy) return;
    if (!next) {
      const ok = await confirmDialog({
        title: "关闭公开主页？",
        message: "关闭后 /explore 和所有公开笔记会立即对外不可见；已发出的分享链接不受影响。",
        confirmLabel: "关闭公开主页",
        danger: true,
      });
      if (!ok) return;
    }
    await siteState.run(
      async () => {
        const r = await api.savePublicSettings({ enabled: next });
        setSettings(r.settings);
        setForm((f) => ({ ...f, enabled: r.settings.enabled }));
      },
      { savedText: next ? "公开主页已开启" : "公开主页已关闭" },
    );
  }

  /** 标题与简介是组合表单：显式保存，避免出现「标题改了但主页没开」的中间态 */
  async function saveSiteInfo() {
    if (!settings || !editable || !infoDirty) return;
    const r = await infoState.run(() =>
      api.savePublicSettings({ title: form.title, description: form.description }),
    );
    if (!r) return;
    setSettings(r.settings);
    setForm(r.settings);
    writeDraft(user.id, null);
  }

  async function unpublish(memo: Memo) {
    const ok = await confirmDialog({
      title: "从公开主页撤下？",
      message: "撤下后不再显示在公开主页；已发出的分享链接不会自动撤回。",
      confirmLabel: "取消公开",
      danger: true,
    });
    if (!ok) return;
    await memoState.run(
      async () => {
        await api.setVisibility(memo.id, "private");
        loadPublicMemos();
        loadShares();
      },
      { savedText: "已取消公开" },
    );
  }

  async function revoke(share: OwnerShare) {
    const ok = await confirmDialog({
      title: "撤回这个分享链接？",
      message: "已经打开链接的访客会立即失去访问权限。",
      confirmLabel: "撤回",
      danger: true,
    });
    if (!ok) return;
    await shareState.run(
      async () => {
        await api.revokeShare(share.id);
        loadShares();
        loadPublicMemos();
      },
      { savedText: "已撤回链接" },
    );
  }

  async function resetPassword(share: OwnerShare) {
    const next = await promptDialog({
      title: "修改分享密码",
      message: "输入新的分享密码（6–64 位），留空则取消密码保护。",
      placeholder: "留空表示不设密码",
      inputType: "password",
      confirmLabel: "保存密码",
      validate: (v) => {
        const pwd = v.trim();
        return pwd && (pwd.length < 6 || pwd.length > 64) ? "密码需为 6–64 位" : null;
      },
    });
    if (next === null) return;
    const pwd = next.trim();
    await shareState.run(
      async () => {
        await api.updateShare(share.id, { password: pwd || null });
        loadShares();
      },
      { savedText: pwd ? "密码已更新" : "已取消密码" },
    );
  }

  const origin = location.origin;
  const activeShares = shares?.filter((s) => !s.revokedAt && (s.expiresAt === null || s.expiresAt > Date.now())) ?? [];
  const inactiveShares =
    shares?.filter((s) => s.revokedAt || (s.expiresAt !== null && s.expiresAt <= Date.now())) ?? [];

  return (
    <div className="settings-stack">
      {loadError && <div className="form-error">{loadError}</div>}

      <Panel
        title="新建笔记的默认可见性"
        desc="只影响网页和 CLI 新建的笔记；MCP、微信同步和洞察另存进来的笔记始终是「仅自己」。公开笔记还要在下方开启公开主页才会对外可见；手动标记为隐私会自动收回。"
        actions={<SaveStatus state={defaultState} />}
      >
        <div className="public-settings">
          <label className="check-inline">
            <input
              type="radio"
              name="default-visibility"
              checked={defaultVisibility === "private"}
              disabled={defaultState.busy}
              onChange={() => changeDefaultVisibility("private")}
            />
            <span>仅自己（默认）</span>
          </label>
          <label className="check-inline">
            <input
              type="radio"
              name="default-visibility"
              checked={defaultVisibility === "public"}
              disabled={defaultState.busy}
              onChange={() => changeDefaultVisibility("public")}
            />
            <span>公开（直接出现在公开主页）</span>
          </label>
        </div>
        <SaveError state={defaultState} />
      </Panel>

      <Panel
        title="公开主页"
        desc={
          <>
            开启后，任何拿到 <code>{origin}/explore</code> 的人都能浏览你设为「公开」的笔记。
            {!editable && " 只有管理员可以修改这些设置。"}
          </>
        }
        actions={<SaveStatus state={siteState} />}
      >
        <div className="public-settings">
          <label className="check-inline">
            <input
              type="checkbox"
              checked={settings?.enabled ?? false}
              disabled={!editable || !settings || siteState.busy}
              onChange={(e) => toggleSite(e.target.checked)}
            />
            <span>开启公开主页</span>
          </label>
          {settings?.enabled && (
            <a className="btn btn-ghost" href="/explore" target="_blank" rel="noreferrer">
              打开公开主页
            </a>
          )}
        </div>
        <SaveError state={siteState} />
      </Panel>

      <Panel
        title="公开主页信息"
        desc="公开主页上的站点标题和一句话简介，改完点保存（或 Ctrl / ⌘ + Enter）才生效。"
        actions={!editable ? <span className="muted small">仅管理员可修改</span> : undefined}
      >
        <div className="public-settings">
          <label>
            <span>站点标题</span>
            <input
              value={form.title}
              maxLength={80}
              disabled={!editable || !settings}
              onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
              onKeyDown={infoKeyDown}
              placeholder="mote"
            />
          </label>
          <label>
            <span>简介</span>
            <textarea
              className="textarea"
              value={form.description}
              maxLength={300}
              disabled={!editable || !settings}
              onChange={(e) => setForm((f) => ({ ...f, description: e.target.value }))}
              onKeyDown={infoKeyDown}
              placeholder="一句话介绍这个公开主页"
              rows={2}
            />
          </label>
          <SaveBar
            state={infoState}
            dirty={infoDirty}
            onSave={saveSiteInfo}
            disabled={!editable || !settings}
            label="保存信息"
          />
        </div>
        <SaveError state={infoState} />
      </Panel>

      <Panel
        title="公开笔记"
        desc="只有未标记隐私的笔记才能公开。取消公开不会自动撤回分享链接。"
        actions={<span className="muted small">{publicMemos?.length ?? 0} 条</span>}
      >
        {publicMemos === null ? (
          <div className="muted small">加载中…</div>
        ) : publicMemos.length === 0 ? (
          <div className="muted small">还没有公开笔记。在笔记卡片的「···」菜单里选择「公开笔记」。</div>
        ) : (
          <div className="token-list">
            {publicMemos.map((m) => (
              <div key={m.id} className="token-row">
                <div className="token-main">
                  <div className="token-name">{excerpt(m.content)}</div>
                  <div className="muted small">
                    {formatDate(m.createdAt)}
                    {m.shareCount ? ` · ${m.shareCount} 个分享链接` : ""}
                  </div>
                </div>
                <a className="btn btn-ghost btn-sm" href={`/m/${m.id}`} target="_blank" rel="noreferrer">
                  打开
                </a>
                <button
                  className="btn btn-ghost btn-sm danger-text"
                  disabled={memoState.busy}
                  onClick={() => unpublish(m)}
                >
                  取消公开
                </button>
              </div>
            ))}
          </div>
        )}
        <SaveError state={memoState} />
      </Panel>

      <Panel
        title="分享链接"
        desc="分享链接独立于公开状态：即使笔记只在「仅自己」，拿到链接和密码的人仍然可以查看。"
        actions={<span className="muted small">{activeShares.length} 个有效</span>}
      >
        {shares === null ? (
          <div className="muted small">加载中…</div>
        ) : activeShares.length === 0 ? (
          <div className="muted small">还没有分享链接。在笔记卡片的「···」菜单里选择「分享…」。</div>
        ) : (
          <div className="share-list">
            {activeShares.map((s) => (
              <div key={s.id} className="share-row">
                <div className="share-main">
                  <div className="share-note">{s.memoExcerpt}</div>
                  <div className="code-line">
                    <code>{s.url}</code>
                    <CopyButton text={s.url} />
                  </div>
                  <div className="share-meta muted small">
                    {s.hasPassword ? "密码保护" : "无密码"} · 过期：{s.expiresAt ? formatDate(s.expiresAt) : "永久"} · 访问{" "}
                    {s.viewCount} 次
                    {s.memoVisibility === "public" ? " · 笔记已公开" : ""}
                  </div>
                </div>
                <div className="share-actions">
                  <a className="btn btn-ghost btn-sm" href={s.url} target="_blank" rel="noreferrer">
                    打开
                  </a>
                  <button className="btn btn-ghost btn-sm" disabled={shareState.busy} onClick={() => resetPassword(s)}>
                    重设密码
                  </button>
                  <button
                    className="btn btn-ghost btn-sm danger-text"
                    disabled={shareState.busy}
                    onClick={() => revoke(s)}
                  >
                    撤回
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
        {inactiveShares.length > 0 && (
          <details className="share-revoked">
            <summary className="muted small">已失效（{inactiveShares.length}）</summary>
            <div className="share-list">
              {inactiveShares.map((s) => (
                <div key={s.id} className="share-row revoked">
                  <div className="share-main">
                    <div className="share-note muted">{s.memoExcerpt}</div>
                    <div className="share-meta muted small">
                      {s.revokedAt ? `撤回于 ${formatDate(s.revokedAt)}` : `过期于 ${formatDate(s.expiresAt)}`}
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </details>
        )}
        <SaveError state={shareState} />
      </Panel>
    </div>
  );
}
