// 公开笔记与分享链接。
//
// 两套路由：
//   sharing       —— 登录后的管理接口（requireUser）
//   publicSharing —— 匿名公开接口（/api/public）
//
// 安全边界见 docs/dev/SHARE-DESIGN.md：公开接口只使用 toPublicMemo()，
// 隐私 memo 永远不可见，撤回 / 下线立即生效（no-store）。
import { Hono, type Context } from "hono";
import { deleteCookie, getCookie, setCookie } from "hono/cookie";
import type { AppEnv } from "./env";
import { hashPassword, requireUser, verifyPassword } from "./auth";
import { randomToken, sha256 } from "./lib/crypto";
import { batchGetLinkMetadata } from "./link-metadata";
import { canonicalizePreviewUrl, extractPreviewUrls } from "../shared/link-preview";
import {
  getDefaultVisibility,
  getPublicMemo,
  getShareMemo,
  listPublicMemos,
  listPublicTags,
  LIVE_SQL,
  MemoError,
  PUBLIC_VISIBLE_SQL,
  setDefaultVisibility,
  setMemoVisibility,
  type MemoVisibility,
} from "./memo-service";

type ShareRow = {
  id: string;
  memo_id: string;
  user_id: string;
  token: string;
  password_hash: string | null;
  expires_at: number | null;
  created_at: number;
  last_viewed_at: number | null;
  view_count: number;
  revoked_at: number | null;
  memo_content?: string;
  memo_created_at?: number;
  memo_updated_at?: number;
  memo_visibility?: string;
  memo_is_private?: number;
  memo_deleted_at?: number | null;
  author_name?: string | null;
};

type SiteSettings = { enabled: boolean; title: string; description: string };

const SHARE_TTL_MS = 12 * 3600_000;
const UNLOCK_WINDOW_MS = 15 * 60_000;
const MAX_ATTEMPTS = 8;
const PASSWORD_MIN = 6;
const PASSWORD_MAX = 64;
const TITLE_MAX = 80;
const DESCRIPTION_MAX = 300;
const EXPIRY_DAYS = [1, 7, 30];

const SHARE_SELECT = `SELECT s.*, u.name AS author_name,
    m.content AS memo_content, m.created_at AS memo_created_at, m.updated_at AS memo_updated_at,
    m.visibility AS memo_visibility, m.is_private AS memo_is_private, m.deleted_at AS memo_deleted_at
  FROM memo_shares s
  JOIN memos m ON m.id = s.memo_id
  JOIN users u ON u.id = s.user_id`;

function originOf(c: Context<AppEnv>) {
  return new URL(c.req.url).origin;
}

function shareCookieName(shareId: string) {
  return `mote_share_${shareId}`;
}

function clientIp(c: Context<AppEnv>) {
  // Cloudflare 边缘会覆写 CF-Connecting-IP；不回退信任客户端可伪造的 X-Forwarded-For
  return c.req.header("CF-Connecting-IP")?.trim() || "local";
}

function hasPassword(row: ShareRow) {
  return Boolean(row.password_hash);
}

function isExpired(row: ShareRow) {
  return row.expires_at !== null && row.expires_at <= Date.now();
}

function isUsable(row: ShareRow) {
  return !row.revoked_at && !isExpired(row) && row.memo_is_private === 0 && !row.memo_deleted_at;
}

function excerpt(content: string) {
  const text = content
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_`~|-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return text.length > 120 ? text.slice(0, 120) + "…" : text || "（无正文）";
}

function toShare(c: Context<AppEnv>, row: ShareRow, withMemo = false) {
  const base = {
    id: row.id,
    memoId: row.memo_id,
    url: `${originOf(c)}/s/${row.token}`,
    token: row.token,
    hasPassword: hasPassword(row),
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    lastViewedAt: row.last_viewed_at,
    viewCount: row.view_count,
    revokedAt: row.revoked_at,
  };
  if (!withMemo) return base;
  return {
    ...base,
    memoExcerpt: excerpt(row.memo_content ?? ""),
    memoCreatedAt: row.memo_created_at ?? null,
    memoVisibility: row.memo_visibility === "public" ? "public" : "private",
    memoPrivate: row.memo_is_private === 1,
  };
}

function noStore(c: Context<AppEnv>) {
  c.header("Cache-Control", "no-store");
}

async function loadShareByToken(db: D1Database, token: string) {
  return db.prepare(`${SHARE_SELECT} WHERE s.token = ?`).bind(token).first<ShareRow>();
}

async function loadShareById(db: D1Database, id: string, userId?: string) {
  const extra = userId ? " AND s.user_id = ?" : "";
  return db
    .prepare(`${SHARE_SELECT} WHERE s.id = ?${extra}`)
    .bind(...(userId ? [id, userId] : [id]))
    .first<ShareRow>();
}

async function loadShareByIdAny(db: D1Database, id: string) {
  return loadShareById(db, id);
}

async function readSite(db: D1Database): Promise<SiteSettings> {
  const row = await db
    .prepare("SELECT public_enabled, public_title, public_description FROM site_settings WHERE id = 1")
    .first<{ public_enabled: number; public_title: string | null; public_description: string | null }>();
  return {
    enabled: row?.public_enabled === 1,
    title: row?.public_title?.trim() || "mote",
    description: row?.public_description?.trim() || "",
  };
}

/** 校验密码分享的解锁 Cookie；返回对应的 share_unlocks 会话是否有效 */
async function isUnlocked(c: Context<AppEnv>, shareId: string) {
  const secret = getCookie(c, shareCookieName(shareId));
  if (!secret) return false;
  const row = await c.env.DB.prepare(
    "SELECT 1 AS ok FROM share_unlocks WHERE id_hash = ? AND share_id = ? AND expires_at > ?",
  )
    .bind(await sha256(secret), shareId, Date.now())
    .first<{ ok: number }>();
  return Boolean(row);
}

function setUnlockCookie(c: Context<AppEnv>, shareId: string, secret: string) {
  setCookie(c, shareCookieName(shareId), secret, {
    httpOnly: true,
    secure: new URL(c.req.url).protocol === "https:",
    sameSite: "Lax",
    path: "/api/public",
    maxAge: SHARE_TTL_MS / 1000,
  });
}

function clearUnlockCookie(c: Context<AppEnv>, shareId: string) {
  deleteCookie(c, shareCookieName(shareId), { path: "/api/public" });
}

async function markViewed(db: D1Database, shareId: string) {
  await db
    .prepare("UPDATE memo_shares SET view_count = view_count + 1, last_viewed_at = ? WHERE id = ?")
    .bind(Date.now(), shareId)
    .run();
}

function shareState(row: ShareRow) {
  return {
    id: row.id,
    hasPassword: hasPassword(row),
    expiresAt: row.expires_at,
    createdAt: row.created_at,
  };
}

/** 分享链接的可见性状态；content 只在最终返回正文时取 */
async function shareAccess(c: Context<AppEnv>, row: ShareRow, requirePassword = true): Promise<Response | null> {
  if (row.revoked_at || row.memo_is_private === 1 || row.memo_deleted_at) {
    return c.json({ error: "链接无效或已失效" }, 404);
  }
  if (isExpired(row)) {
    noStore(c);
    return c.json({ status: "expired", error: "链接已过期" }, 410);
  }
  if (requirePassword && hasPassword(row) && !(await isUnlocked(c, row.id))) {
    noStore(c);
    return c.json({
      status: "password",
      share: shareState(row),
      authorName: row.author_name || "匿名",
      memoCreatedAt: row.memo_created_at ?? null,
    });
  }
  return null;
}

function normalizePassword(value: unknown): string | null | undefined {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "string") return undefined;
  if (value.length < PASSWORD_MIN || value.length > PASSWORD_MAX) return undefined;
  return value;
}

function expiryFromDays(value: unknown): number | null | undefined {
  if (value === null || value === undefined || value === 0 || value === "") return null;
  const days = Number(value);
  if (!EXPIRY_DAYS.includes(days)) return undefined;
  return Date.now() + days * 86400_000;
}

// ---------- 登录后的管理接口 ----------

export const sharing = new Hono<AppEnv>();

// 分享管理页会返回完整链接，禁止浏览器缓存
sharing.use("*", async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
});

sharing.onError((err, c) => {
  if (err instanceof MemoError) return c.json({ error: err.message }, err.status);
  throw err;
});

sharing.get("/memos/:id/shares", requireUser, async (c) => {
  const { results } = await c.env.DB.prepare(`${SHARE_SELECT} WHERE s.memo_id = ? AND s.user_id = ? ORDER BY s.created_at DESC`)
    .bind(c.req.param("id"), c.get("user").id)
    .all<ShareRow>();
  return c.json({ shares: results.map((row) => toShare(c, row)) });
});

sharing.post("/memos/:id/shares", requireUser, async (c) => {
  const userId = c.get("user").id;
  const memoId = c.req.param("id");
  const memo = await c.env.DB.prepare("SELECT is_private FROM memos WHERE id = ? AND user_id = ? AND deleted_at IS NULL")
    .bind(memoId, userId)
    .first<{ is_private: number }>();
  if (!memo) return c.json({ error: "不存在" }, 404);
  if (memo.is_private) return c.json({ error: "隐私笔记不能分享，请先取消隐私" }, 400);

  const body = await c.req
    .json<{ password?: string | null; expiresInDays?: number | null }>()
    .catch(() => ({} as { password?: string | null; expiresInDays?: number | null }));
  const password = normalizePassword(body.password);
  if (password === undefined) return c.json({ error: `密码需为 ${PASSWORD_MIN}–${PASSWORD_MAX} 位` }, 400);
  const expiresAt = expiryFromDays(body.expiresInDays);
  if (expiresAt === undefined) return c.json({ error: "有效期只能是 1、7、30 天或永久" }, 400);

  const count = await c.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM memo_shares WHERE memo_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
  )
    .bind(memoId, Date.now())
    .first<{ n: number }>();
  if ((count?.n ?? 0) >= 20) return c.json({ error: "这条笔记的分享链接太多了，请先撤回一些" }, 400);

  const now = Date.now();
  const id = crypto.randomUUID();
  const token = randomToken(16);
  const passwordHash = password ? await hashPassword(password) : null;
  await c.env.DB.prepare(
    `INSERT INTO memo_shares (id, memo_id, user_id, token, password_hash, expires_at, created_at, view_count)
     VALUES (?, ?, ?, ?, ?, ?, ?, 0)`,
  )
    .bind(id, memoId, userId, token, passwordHash, expiresAt, now)
    .run();
  const row = await loadShareById(c.env.DB, id, userId);
  return c.json({ share: row ? toShare(c, row) : null }, 201);
});

sharing.patch("/shares/:id", requireUser, async (c) => {
  const userId = c.get("user").id;
  const id = c.req.param("id");
  const row = await loadShareById(c.env.DB, id, userId);
  if (!row || row.revoked_at !== null) return c.json({ error: "不存在或已撤回" }, 404);
  const body = await c.req
    .json<{ password?: string | null; expiresInDays?: number | null }>()
    .catch(() => ({} as { password?: string | null; expiresInDays?: number | null }));
  const changes: string[] = [];
  const params: unknown[] = [];

  if (Object.prototype.hasOwnProperty.call(body, "password")) {
    const password = normalizePassword(body.password);
    if (password === undefined) return c.json({ error: `密码需为 ${PASSWORD_MIN}–${PASSWORD_MAX} 位` }, 400);
    changes.push("password_hash = ?");
    params.push(password ? await hashPassword(password) : null);
  }
  if (Object.prototype.hasOwnProperty.call(body, "expiresInDays")) {
    const expiresAt = expiryFromDays(body.expiresInDays);
    if (expiresAt === undefined) return c.json({ error: "有效期只能是 1、7、30 天或永久" }, 400);
    changes.push("expires_at = ?");
    params.push(expiresAt);
  }
  if (!changes.length) return c.json({ error: "没有要修改的内容" }, 400);

  // 改密码与作废已有解锁记录放在同一个事务里，防止旧访客继续绕过新密码
  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare(
      `UPDATE memo_shares SET ${changes.join(", ")} WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
    ).bind(...params, id, userId),
  ];
  if (Object.prototype.hasOwnProperty.call(body, "password")) {
    stmts.push(c.env.DB.prepare("DELETE FROM share_unlocks WHERE share_id = ?").bind(id));
  }
  const [updateRes] = await c.env.DB.batch(stmts);
  if (!updateRes?.meta.changes) return c.json({ error: "不存在或已撤回" }, 404);
  const updated = await loadShareById(c.env.DB, id, userId);
  return c.json({ share: updated ? toShare(c, updated) : null });
});

sharing.delete("/shares/:id", requireUser, async (c) => {
  const id = c.req.param("id");
  const userId = c.get("user").id;
  const now = Date.now();
  const res = await c.env.DB.prepare(
    "UPDATE memo_shares SET revoked_at = ? WHERE id = ? AND user_id = ? AND revoked_at IS NULL",
  )
    .bind(now, id, userId)
    .run();
  if (!res.meta.changes) return c.json({ error: "不存在或已撤回" }, 404);
  await c.env.DB.prepare("DELETE FROM share_unlocks WHERE share_id = ?").bind(id).run();
  return c.json({ ok: true });
});

sharing.get("/shares", requireUser, async (c) => {
  const { results } = await c.env.DB.prepare(`${SHARE_SELECT} WHERE s.user_id = ? ORDER BY s.created_at DESC`)
    .bind(c.get("user").id)
    .all<ShareRow>();
  return c.json({ shares: results.map((row) => toShare(c, row, true)) });
});

sharing.patch("/memos/:id/visibility", requireUser, async (c) => {
  const body = await c.req
    .json<{ visibility?: string }>()
    .catch(() => ({} as { visibility?: string }));
  const visibility = body.visibility;
  if (visibility !== "private" && visibility !== "public") return c.json({ error: "可见性参数不正确" }, 400);
  const memo = await setMemoVisibility(c.env.DB, c.get("user").id, c.req.param("id"), visibility as MemoVisibility);
  return c.json({ memo });
});

sharing.get("/settings/public", requireUser, async (c) => {
  const site = await readSite(c.env.DB);
  return c.json({ settings: site, canEdit: c.get("user").role === "admin" });
});

sharing.put("/settings/public", requireUser, async (c) => {
  const user = c.get("user");
  if (user.role !== "admin") return c.json({ error: "只有管理员可以修改公开主页设置" }, 403);
  const body = await c.req
    .json<{ enabled?: boolean; title?: string; description?: string }>()
    .catch(() => ({} as { enabled?: boolean; title?: string; description?: string }));
  const current = await readSite(c.env.DB);
  const enabled = typeof body.enabled === "boolean" ? body.enabled : current.enabled;
  const title =
    body.title === undefined ? current.title : String(body.title ?? "").trim().slice(0, TITLE_MAX);
  const description =
    body.description === undefined
      ? current.description
      : String(body.description ?? "").trim().slice(0, DESCRIPTION_MAX);
  await c.env.DB.prepare(
    `INSERT INTO site_settings (id, public_enabled, public_title, public_description, updated_at)
     VALUES (1, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET public_enabled = excluded.public_enabled, public_title = excluded.public_title,
       public_description = excluded.public_description, updated_at = excluded.updated_at`,
  )
    .bind(enabled ? 1 : 0, title || null, description || null, Date.now())
    .run();
  return c.json({ settings: await readSite(c.env.DB) });
});

/** 新建笔记的默认可见性：只影响网页与 CLI，存储在该用户的 user_settings */
sharing.get("/settings/default-visibility", requireUser, async (c) =>
  c.json({ defaultVisibility: await getDefaultVisibility(c.env.DB, c.get("user").id) }),
);

sharing.put("/settings/default-visibility", requireUser, async (c) => {
  const body = await c.req
    .json<{ defaultVisibility?: string }>()
    .catch(() => ({} as { defaultVisibility?: string }));
  const visibility = body.defaultVisibility;
  if (visibility !== "private" && visibility !== "public") return c.json({ error: "可见性参数不正确" }, 400);
  await setDefaultVisibility(c.env.DB, c.get("user").id, visibility as MemoVisibility);
  return c.json({ defaultVisibility: visibility });
});

// ---------- 匿名公开接口 ----------

export const publicSharing = new Hono<AppEnv>();

publicSharing.use("*", async (c, next) => {
  await next();
  c.header("Cache-Control", "no-store");
});

publicSharing.get("/site", async (c) => {
  return c.json(await readSite(c.env.DB));
});

publicSharing.get("/explore", async (c) => {
  const site = await readSite(c.env.DB);
  if (!site.enabled) return c.json({ error: "公开主页未开启" }, 404);
  const limit = Math.min(Math.max(Math.trunc(Number(c.req.query("limit"))) || 30, 1), 100);
  const [list, tags] = await Promise.all([
    listPublicMemos(c.env.DB, {
      tag: c.req.query("tag"),
      cursor: c.req.query("cursor"),
      limit,
    }),
    listPublicTags(c.env.DB),
  ]);
  return c.json({ ...list, tags, site });
});

publicSharing.get("/memos/:id", async (c) => {
  const site = await readSite(c.env.DB);
  if (!site.enabled) return c.json({ error: "公开主页未开启" }, 404);
  const memo = await getPublicMemo(c.env.DB, c.req.param("id"));
  if (!memo) return c.json({ error: "笔记不存在或未公开" }, 404);
  return c.json({ memo, site });
});

publicSharing.get("/shares/:token", async (c) => {
  const row = await loadShareByToken(c.env.DB, c.req.param("token"));
  if (!row) return c.json({ error: "链接无效或已失效" }, 404);
  const blocked = await shareAccess(c, row);
  if (blocked) return blocked;
  const memo = await getShareMemo(c.env.DB, row.memo_id);
  if (!memo) return c.json({ error: "链接无效或已失效" }, 404);
  await markViewed(c.env.DB, row.id);
  return c.json({ status: "ok", share: shareState(row), memo });
});

publicSharing.post("/shares/:token/unlock", async (c) => {
  const row = await loadShareByToken(c.env.DB, c.req.param("token"));
  if (!row) return c.json({ error: "链接无效或已失效" }, 404);
  const blocked = await shareAccess(c, row, false);
  if (blocked) return blocked;
  if (!hasPassword(row)) {
    const memo = await getShareMemo(c.env.DB, row.memo_id);
    if (!memo) return c.json({ error: "链接无效或已失效" }, 404);
    return c.json({ status: "ok", share: shareState(row), memo });
  }

  const now = Date.now();
  const ip = clientIp(c);
  const key = await sha256(`${row.id}:${ip}`);
  const attempt = await c.env.DB.prepare("SELECT count, first_at, locked_until FROM share_attempts WHERE key = ?")
    .bind(key)
    .first<{ count: number; first_at: number; locked_until: number | null }>();
  if (attempt?.locked_until && attempt.locked_until > now) {
    return c.json(
      { error: "尝试次数过多，请稍后再试", retryAfter: Math.ceil((attempt.locked_until - now) / 1000) },
      429,
    );
  }

  const body = await c.req
    .json<{ password?: string }>()
    .catch(() => ({} as { password?: string }));
  const rawPwd = String(body.password ?? "");
  const ok = rawPwd.length <= PASSWORD_MAX && (await verifyPassword(rawPwd, row.password_hash!));
  if (!ok) {
    // 单条 SQL 原子累加失败次数，避免并发密码试错绕过 MAX_ATTEMPTS
    const nextAttempt = await c.env.DB.prepare(
      `INSERT INTO share_attempts (key, count, first_at, locked_until)
       VALUES (?1, 1, ?2, CASE WHEN 1 >= ?4 THEN ?2 + ?3 ELSE NULL END)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE
           WHEN share_attempts.first_at < ?2 - ?3 THEN 1
           ELSE share_attempts.count + 1
         END,
         first_at = CASE
           WHEN share_attempts.first_at < ?2 - ?3 THEN ?2
           ELSE share_attempts.first_at
         END,
         locked_until = CASE
           WHEN share_attempts.locked_until IS NOT NULL AND share_attempts.locked_until > ?2
             THEN share_attempts.locked_until
           WHEN (CASE WHEN share_attempts.first_at < ?2 - ?3 THEN 1 ELSE share_attempts.count + 1 END) >= ?4
             THEN ?2 + ?3
           WHEN share_attempts.first_at < ?2 - ?3 THEN NULL
           ELSE share_attempts.locked_until
         END
       RETURNING count, locked_until`,
    )
      .bind(key, now, UNLOCK_WINDOW_MS, MAX_ATTEMPTS)
      .first<{ count: number; locked_until: number | null }>();
    if (nextAttempt?.locked_until && nextAttempt.locked_until > now) {
      return c.json(
        {
          error: "尝试次数过多，请 15 分钟后再试",
          retryAfter: Math.max(1, Math.ceil((nextAttempt.locked_until - now) / 1000)),
        },
        429,
      );
    }
    return c.json({ error: "密码错误" }, 401);
  }

  await c.env.DB.prepare("DELETE FROM share_attempts WHERE key = ?").bind(key).run();
  const secret = randomToken(32);
  await c.env.DB.prepare("INSERT INTO share_unlocks (id_hash, share_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256(secret), row.id, now + SHARE_TTL_MS, now)
    .run();
  setUnlockCookie(c, row.id, secret);
  const memo = await getShareMemo(c.env.DB, row.memo_id);
  if (!memo) return c.json({ error: "链接无效或已失效" }, 404);
  await markViewed(c.env.DB, row.id);
  return c.json({ status: "ok", share: shareState(row), memo });
});

publicSharing.post("/shares/:token/lock", async (c) => {
  const row = await loadShareByToken(c.env.DB, c.req.param("token"));
  if (!row) return c.json({ error: "链接无效或已失效" }, 404);
  const secret = getCookie(c, shareCookieName(row.id));
  if (secret) {
    await c.env.DB.prepare("DELETE FROM share_unlocks WHERE id_hash = ? AND share_id = ?")
      .bind(await sha256(secret), row.id)
      .run();
  }
  clearUnlockCookie(c, row.id);
  return c.json({ ok: true });
});

publicSharing.get("/attachments/:id", async (c) => {
  const att = await c.env.DB.prepare(
    `SELECT a.r2_key, a.playback_key, a.mime, a.memo_id,
            m.visibility, m.is_private, m.archived_at, m.deleted_at
       FROM attachments a JOIN memos m ON m.id = a.memo_id
      WHERE a.id = ?`,
  )
    .bind(c.req.param("id"))
    .first<{
      r2_key: string | null;
      playback_key: string | null;
      mime: string | null;
      memo_id: string;
      visibility: string;
      is_private: number;
      archived_at: number | null;
      deleted_at: number | null;
    }>();
  if (!att || att.is_private || att.deleted_at) return c.json({ error: "不存在" }, 404);

  const shareId = c.req.query("share");
  if (shareId) {
    const share = await loadShareByIdAny(c.env.DB, shareId);
    if (!share || !isUsable(share) || share.memo_id !== att.memo_id) return c.json({ error: "不存在" }, 404);
    if (hasPassword(share) && !(await isUnlocked(c, share.id))) return c.json({ error: "不存在" }, 404);
  } else {
    const site = await readSite(c.env.DB);
    // 公开主页 / 公开笔记链接：归档或回收站里的 memo 一律不可见
    if (!site.enabled || att.visibility !== "public" || att.archived_at) return c.json({ error: "不存在" }, 404);
  }

  const key = c.req.query("playback") ? att.playback_key : att.r2_key;
  if (!key || !c.env.MEDIA) return c.json({ error: "不存在" }, 404);
  const obj = await c.env.MEDIA.get(key);
  if (!obj) return c.json({ error: "不存在" }, 404);
  const contentType = obj.httpMetadata?.contentType ?? att.mime ?? "application/octet-stream";
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
  };
  if (!contentType.startsWith("image/") && !contentType.startsWith("audio/")) {
    headers["Content-Disposition"] = "attachment";
  }
  return new Response(obj.body, { headers });
});

/** 公开页 / 分享页的只读链接预览缓存：仅允许查询当前可见公开/分享笔记正文里的 URL，防止缓存探测私密笔记 */
publicSharing.post("/link-metadata/batch", async (c) => {
  const body = await c.req
    .json<{ urls?: unknown; shareId?: unknown }>()
    .catch(() => ({ urls: undefined, shareId: undefined }));
  if (!Array.isArray(body.urls)) return c.json({ error: "urls 必须是字符串数组" }, 400);

  const requested: string[] = [];
  const seenReq = new Set<string>();
  for (const raw of body.urls) {
    if (typeof raw !== "string") continue;
    const canonical = canonicalizePreviewUrl(raw);
    if (!canonical || seenReq.has(canonical)) continue;
    seenReq.add(canonical);
    requested.push(canonical);
    if (requested.length >= 20) break;
  }

  const shareId = typeof body.shareId === "string" && body.shareId.trim() ? body.shareId.trim() : null;
  const allowed = new Set<string>();

  if (shareId) {
    const share = await loadShareByIdAny(c.env.DB, shareId);
    if (!share || !isUsable(share)) return c.json({ error: "不存在" }, 404);
    if (hasPassword(share) && !(await isUnlocked(c, share.id))) return c.json({ error: "不存在" }, 404);
    const memo = await getShareMemo(c.env.DB, share.memo_id);
    if (!memo) return c.json({ error: "不存在" }, 404);
    for (const u of extractPreviewUrls(memo.content)) allowed.add(u);
  } else {
    const site = await readSite(c.env.DB);
    if (!site.enabled) return c.json({ error: "公开主页未开启" }, 404);
    if (requested.length) {
      // 用 host 粗筛公开活跃笔记，再以 extractPreviewUrls 精确核对，防止利用公共缓存探测私密笔记 URL
      const hosts = [...new Set(requested.map((u) => new URL(u).hostname.toLowerCase()))];
      const hostClauses = hosts.map(() => "instr(lower(m.content), ?) > 0").join(" OR ");
      const { results } = await c.env.DB.prepare(
        `SELECT m.content FROM memos m
          WHERE ${PUBLIC_VISIBLE_SQL} AND ${LIVE_SQL} AND (${hostClauses})
          LIMIT 200`,
      )
        .bind(...hosts)
        .all<{ content: string }>();
      for (const row of results) {
        for (const u of extractPreviewUrls(row.content)) allowed.add(u);
      }
    }
  }

  const permitted = requested.filter((u) => allowed.has(u));
  if (!permitted.length) return c.json({ metadata: {} });

  const metadata = await batchGetLinkMetadata(c.env.DB, permitted, {
    cacheOnly: true,
    excludeOrigin: originOf(c),
  });
  return c.json({ metadata });
});

/** 定时任务：分批清理过期的解锁会话、限速记录和很久以前撤回的分享（单次上限 500 行防 D1 超时） */
export async function cleanupShares(env: { DB: D1Database }) {
  const now = Date.now();
  const revokedCutoff = now - 30 * 86400_000;
  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM share_unlocks WHERE id_hash IN (SELECT id_hash FROM share_unlocks WHERE expires_at <= ? LIMIT 500)",
    ).bind(now),
    env.DB.prepare(
      "DELETE FROM share_attempts WHERE key IN (SELECT key FROM share_attempts WHERE first_at < ? LIMIT 500)",
    ).bind(now - 24 * 3600_000),
    env.DB.prepare(
      "DELETE FROM share_unlocks WHERE share_id IN (SELECT id FROM memo_shares WHERE revoked_at IS NOT NULL AND revoked_at < ? LIMIT 500)",
    ).bind(revokedCutoff),
    env.DB.prepare(
      "DELETE FROM memo_shares WHERE id IN (SELECT id FROM memo_shares WHERE revoked_at IS NOT NULL AND revoked_at < ? LIMIT 500)",
    ).bind(revokedCutoff),
  ]);
}
