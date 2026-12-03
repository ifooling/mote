import { useEffect, useState, type ReactNode } from "react";
import { api, type Memo, type OwnerShare, type SiteSettings, type User } from "../api";
import { confirmDialog } from "./ConfirmDialog";

function formatDate(ts: number | null) {
  if (!ts) return "—";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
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

export function SharingSection({ user }: { user: User }) {
  const [settings, setSettings] = useState<SiteSettings | null>(null);
  const [canEdit, setCanEdit] = useState(false);
  const editable = canEdit && user.role === "admin";
  const [form, setForm] = useState<SiteSettings>({ enabled: false, title: "mote", description: "" });
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [publicMemos, setPublicMemos] = useState<Memo[] | null>(null);
  const [shares, setShares] = useState<OwnerShare[] | null>(null);
  const [defaultVisibility, setDefaultVisibility] = useState<"private" | "public">("private");
  const [savingDefault, setSavingDefault] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function loadSettings() {
    api
      .publicSettings()
      .then((r) => {
        setSettings(r.settings);
        setForm(r.settings);
        setCanEdit(r.canEdit);
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }

  function loadPublicMemos() {
    api
      .listMemos({ visibility: "public", limit: 100 })
      .then((r) => setPublicMemos(r.memos))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }

  function loadShares() {
    api
      .listShares()
      .then((r) => setShares(r.shares))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }

  function loadDefaultVisibility() {
    api
      .defaultVisibility()
      .then((r) => setDefaultVisibility(r.defaultVisibility))
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }

  useEffect(() => {
    loadSettings();
    loadPublicMemos();
    loadShares();
    loadDefaultVisibility();
  }, []);

  async function changeDefaultVisibility(next: "private" | "public") {
    if (next === defaultVisibility || savingDefault) return;
    if (next === "public") {
      const ok = await confirmDialog({
        title: "设为默认公开？",
        message: "默认公开后，网页与 CLI 新建的笔记会直接出现在公开主页。",
        confirmLabel: "确定开启",
      });
      if (!ok) return;
    }
    const prev = defaultVisibility;
    setDefaultVisibility(next);
    setSavingDefault(true);
    setError(null);
    try {
      const r = await api.saveDefaultVisibility(next);
      setDefaultVisibility(r.defaultVisibility);
    } catch (e) {
      setDefaultVisibility(prev);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSavingDefault(false);
    }
  }

  async function save() {
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      const r = await api.savePublicSettings(form);
      setSettings(r.settings);
      setForm(r.settings);
      setSaved(true);
      setTimeout(() => setSaved(false), 1800);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  }

  async function unpublish(memo: Memo) {
    const ok = await confirmDialog({
      title: "从公开主页撤下？",
      message: "撤下后不再显示在公开主页；已发出的分享链接不会自动撤回。",
      confirmLabel: "取消公开",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.setVisibility(memo.id, "private");
      loadPublicMemos();
      loadShares();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function revoke(share: OwnerShare) {
    const ok = await confirmDialog({
      title: "撤回这个分享链接？",
      message: "已经打开链接的访客会立即失去访问权限。",
      confirmLabel: "撤回",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.revokeShare(share.id);
      loadShares();
      loadPublicMemos();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function resetPassword(share: OwnerShare) {
    const next = window.prompt("新的分享密码（留空表示不设密码，6–64 位）", "");
    if (next === null) return;
    const pwd = next.trim();
    if (pwd && (pwd.length < 6 || pwd.length > 64)) return setError("密码需为 6–64 位");
    try {
      await api.updateShare(share.id, { password: pwd || null });
      loadShares();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  const origin = location.origin;
  const activeShares = shares?.filter((s) => !s.revokedAt && (s.expiresAt === null || s.expiresAt > Date.now())) ?? [];
  const inactiveShares =
    shares?.filter((s) => s.revokedAt || (s.expiresAt !== null && s.expiresAt <= Date.now())) ?? [];

  return (
    <div className="settings-stack">
      {error && <div className="form-error">{error}</div>}

      <Panel
        title="新建笔记的默认可见性"
        desc="只影响网页和 CLI 新建的笔记；MCP、微信同步和洞察另存进来的笔记始终是「仅自己」。公开笔记还要在下方开启公开主页才会对外可见；手动标记为隐私会自动收回。"
      >
        <div className="public-settings">
          <label className="check-inline">
            <input
              type="radio"
              name="default-visibility"
              checked={defaultVisibility === "private"}
              disabled={savingDefault}
              onChange={() => changeDefaultVisibility("private")}
            />
            <span>仅自己（默认）</span>
          </label>
          <label className="check-inline">
            <input
              type="radio"
              name="default-visibility"
              checked={defaultVisibility === "public"}
              disabled={savingDefault}
              onChange={() => changeDefaultVisibility("public")}
            />
            <span>公开（直接出现在公开主页）</span>
          </label>
        </div>
      </Panel>

      <Panel
        title="公开主页"
        desc={
          <>
            开启后，任何拿到 <code>{origin}/explore</code> 的人都能浏览你设为「公开」的笔记。
            {!editable && " 只有管理员可以修改这些设置。"}
          </>
        }
      >
        <div className="public-settings">
          <label className="check-inline">
            <input
              type="checkbox"
              checked={form.enabled}
              disabled={!editable || !settings}
              onChange={(e) => setForm((f) => ({ ...f, enabled: e.target.checked }))}
            />
            <span>开启公开主页</span>
          </label>
          <label>
            <span>站点标题</span>
            <input
              value={form.title}
              maxLength={80}
              disabled={!editable || !settings}
              onChange={(e) => setForm((f) => ({ ...f, title: e.target.value }))}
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
              placeholder="一句话介绍这个公开主页"
              rows={2}
            />
          </label>
          <div className="card-actions">
            <button className="btn btn-primary" disabled={!editable || saving || !settings} onClick={save}>
              {saving ? "保存中…" : "保存设置"}
            </button>
            {saved && <span className="form-ok">已保存</span>}
            {form.enabled && (
              <a className="btn btn-ghost" href="/explore" target="_blank" rel="noreferrer">
                打开公开主页
              </a>
            )}
          </div>
        </div>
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
                <button className="btn btn-ghost btn-sm danger-text" onClick={() => unpublish(m)}>
                  取消公开
                </button>
              </div>
            ))}
          </div>
        )}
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
                  <button className="btn btn-ghost btn-sm" onClick={() => resetPassword(s)}>
                    重设密码
                  </button>
                  <button className="btn btn-ghost btn-sm danger-text" onClick={() => revoke(s)}>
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
      </Panel>
    </div>
  );
}
