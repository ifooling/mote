import { useEffect, useState, type FormEvent } from "react";
import { api, type Memo, type MemoShare } from "../api";
import { confirmDialog, promptDialog } from "./ConfirmDialog";
import { toast } from "../toast";

interface Props {
  memo: Memo;
  onClose: () => void;
  onCountChange?: (count: number) => void;
}

const EXPIRY_OPTIONS = [
  { value: null, label: "永久有效" },
  { value: 1, label: "1 天" },
  { value: 7, label: "7 天" },
  { value: 30, label: "30 天" },
];

function formatDate(ts: number | null) {
  if (!ts) return "永久";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function CopyButton({ text, label = "复制" }: { text: string; label?: string }) {
  const [done, setDone] = useState(false);
  return (
    <button
      type="button"
      className="btn btn-ghost btn-sm"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setDone(true);
          setTimeout(() => setDone(false), 1500);
        } catch {
          toast.error("复制失败，请手动选中复制");
        }
      }}
    >
      {done ? "已复制" : label}
    </button>
  );
}

export function ShareDialog({ memo, onClose, onCountChange }: Props) {
  const [shares, setShares] = useState<MemoShare[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [passwordMode, setPasswordMode] = useState<"none" | "custom">("none");
  const [password, setPassword] = useState("");
  const [days, setDays] = useState<number | null>(null);
  const [created, setCreated] = useState<{ url: string; password: string } | null>(null);

  function load() {
    api
      .listMemoShares(memo.id)
      .then((r) => {
        setShares(r.shares);
        onCountChange?.(
          r.shares.filter((s) => !s.revokedAt && (s.expiresAt === null || s.expiresAt > Date.now())).length,
        );
      })
      .catch((e) => setError(e instanceof Error ? e.message : String(e)));
  }

  useEffect(load, [memo.id]);

  async function create(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (passwordMode === "custom" && (password.length < 6 || password.length > 64)) {
      setError("密码需为 6–64 位");
      return;
    }
    setBusy(true);
    try {
      const r = await api.createShare(memo.id, {
        password: passwordMode === "custom" ? password : null,
        expiresInDays: days,
      });
      setCreated({ url: r.share.url, password: passwordMode === "custom" ? password : "" });
      setPassword("");
      setPasswordMode("none");
      setDays(null);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  }

  async function revoke(share: MemoShare) {
    const ok = await confirmDialog({
      title: "撤回这个分享链接？",
      message: "已经打开链接的访客会立即失去访问权限。",
      confirmLabel: "撤回",
      danger: true,
    });
    if (!ok) return;
    try {
      await api.revokeShare(share.id);
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  async function resetPassword(share: MemoShare) {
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
    try {
      await api.updateShare(share.id, { password: pwd || null });
      toast.success(pwd ? "分享密码已更新" : "已取消密码保护");
      load();
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <div className="dialog-backdrop" role="presentation" onMouseDown={onClose}>
      <div className="dialog dialog-wide" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <h2>分享这条笔记</h2>
        <p className="muted small">
          拿到链接的人无需登录即可查看。开启密码后，对方需要先输入密码。
        </p>

        {created && (
          <div className="notice-ok">
            <div>
              <b>分享链接已创建。</b>复制后发给对方。
            </div>
            <div className="code-line">
              <code>{created.url}</code>
              <CopyButton text={created.url} label="复制链接" />
            </div>
            {created.password && (
              <div className="code-line">
                <code>{created.password}</code>
                <CopyButton text={created.password} label="复制密码" />
              </div>
            )}
            <div>
              <button type="button" className="btn btn-ghost btn-sm" onClick={() => setCreated(null)}>
                知道了
              </button>
            </div>
          </div>
        )}

        <form className="share-form" onSubmit={create}>
          <div className="form-row">
            <label>
              <span>密码</span>
              <select value={passwordMode} onChange={(e) => setPasswordMode(e.target.value as "none" | "custom")}>
                <option value="none">不设密码</option>
                <option value="custom">设置密码</option>
              </select>
            </label>
            {passwordMode === "custom" && (
              <label className="grow">
                <span>分享密码</span>
                <input
                  type="text"
                  value={password}
                  onChange={(e) => setPassword(e.target.value)}
                  placeholder="6–64 位"
                  autoComplete="off"
                />
              </label>
            )}
            <label>
              <span>有效期</span>
              <select value={days ?? ""} onChange={(e) => setDays(e.target.value ? Number(e.target.value) : null)}>
                {EXPIRY_OPTIONS.map((o) => (
                  <option key={o.label} value={o.value ?? ""}>
                    {o.label}
                  </option>
                ))}
              </select>
            </label>
            <button className="btn btn-primary form-row-btn" disabled={busy}>
              {busy ? "创建中…" : "创建链接"}
            </button>
          </div>
        </form>

        {error && <div className="form-error">{error}</div>}

        <div className="share-list-head">
          <b>已有链接</b>
          <span className="muted small">{shares?.length ?? 0} 个</span>
        </div>
        {shares === null ? (
          <div className="muted small">加载中…</div>
        ) : shares.length === 0 ? (
          <div className="muted small">还没有分享链接。</div>
        ) : (
          <div className="share-list">
            {shares.map((s) => {
              const revoked = s.revokedAt !== null;
              const expired = s.expiresAt !== null && s.expiresAt <= Date.now();
              return (
                <div key={s.id} className={"share-row" + (revoked ? " revoked" : "")}>
                  <div className="share-main">
                    <div className="code-line">
                      <code>{s.url}</code>
                      {!revoked && <CopyButton text={s.url} />}
                    </div>
                    <div className="share-meta muted small">
                      {s.hasPassword ? "密码保护" : "无密码"}
                      {" · "}
                      {expired ? "已过期" : `过期：${formatDate(s.expiresAt)}`}
                      {" · "}
                      访问 {s.viewCount} 次
                      {revoked ? " · 已撤回" : ""}
                    </div>
                  </div>
                  {!revoked && (
                    <div className="share-actions">
                      <a className="btn btn-ghost btn-sm" href={s.url} target="_blank" rel="noreferrer">
                        打开
                      </a>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => resetPassword(s)}>
                        重设密码
                      </button>
                      <button type="button" className="btn btn-ghost btn-sm danger-text" onClick={() => revoke(s)}>
                        撤回
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        <div className="dialog-actions">
          <span className="muted small">撤回或修改密码会立即让已打开的访客失效。</span>
          <span className="spacer" />
          <button type="button" className="btn btn-ghost" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
