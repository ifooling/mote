// 轻量 D1 速率限制与认证清理工具，用于登录、初始化、改密及设备码接口防暴力破解与刷表。
import type { Context } from "hono";
import type { AppEnv, Env } from "../env";

export interface RateLimitPolicy {
  windowMs: number;
  max: number;
  blockMs?: number;
}

interface RateLimitRow {
  count: number;
  window_start: number;
  blocked_until: number | null;
}

/** 仅信任 Cloudflare 边缘注入的 CF-Connecting-IP，不回退信任客户端可伪造的 X-Forwarded-For */
export function clientIp(c: Context<AppEnv>): string {
  return c.req.header("CF-Connecting-IP")?.trim() || "local";
}

/** 检查是否已被限速；仅读不递增（适用于“只计失败次数”的登录 / 改密场景） */
export async function checkRateLimit(
  db: D1Database,
  key: string,
  policy: RateLimitPolicy,
): Promise<{ allowed: true } | { allowed: false; retryAfter: number }> {
  const now = Date.now();
  const row = await db
    .prepare("SELECT count, window_start, blocked_until FROM rate_limits WHERE key = ?")
    .bind(key)
    .first<RateLimitRow>();
  if (!row) return { allowed: true };
  if (row.blocked_until && row.blocked_until > now) {
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((row.blocked_until - now) / 1000)) };
  }
  if (now - row.window_start < policy.windowMs && row.count >= policy.max) {
    const until = policy.blockMs ? row.window_start + policy.blockMs : row.window_start + policy.windowMs;
    return { allowed: false, retryAfter: Math.max(1, Math.ceil(Math.max(1000, until - now) / 1000)) };
  }
  return { allowed: true };
}

/** 原子记录一次命中（失败或消耗配额）；到达阈值时写入 blocked_until，避免并发读改写竞态 */
export async function recordRateLimitHit(
  db: D1Database,
  key: string,
  policy: RateLimitPolicy,
): Promise<{ count: number; blockedUntil: number | null }> {
  const now = Date.now();
  const blockMs = policy.blockMs ?? policy.windowMs;
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (key, count, window_start, blocked_until)
       VALUES (?1, 1, ?2, CASE WHEN 1 >= ?4 THEN ?2 + ?5 ELSE NULL END)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE
           WHEN ?2 - rate_limits.window_start >= ?3 THEN 1
           ELSE rate_limits.count + 1
         END,
         window_start = CASE
           WHEN ?2 - rate_limits.window_start >= ?3 THEN ?2
           ELSE rate_limits.window_start
         END,
         blocked_until = CASE
           WHEN rate_limits.blocked_until IS NOT NULL AND rate_limits.blocked_until > ?2
             THEN rate_limits.blocked_until
           WHEN (CASE WHEN ?2 - rate_limits.window_start >= ?3 THEN 1 ELSE rate_limits.count + 1 END) >= ?4
             THEN ?2 + ?5
           WHEN ?2 - rate_limits.window_start >= ?3 THEN NULL
           ELSE rate_limits.blocked_until
         END
       RETURNING count, blocked_until`,
    )
    .bind(key, now, policy.windowMs, policy.max, blockMs)
    .first<{ count: number; blocked_until: number | null }>();
  return { count: row?.count ?? 1, blockedUntil: row?.blocked_until ?? null };
}

/** 认证成功后清零失败计数 */
export async function clearRateLimit(db: D1Database, key: string): Promise<void> {
  await db.prepare("DELETE FROM rate_limits WHERE key = ?").bind(key).run();
}

/** 原子固定窗口频控：单条 SQL 检查并消耗配额，消除高并发 TOCTOU 绕过 */
export async function consumeRateLimit(
  db: D1Database,
  key: string,
  policy: RateLimitPolicy,
): Promise<{ allowed: true } | { allowed: false; retryAfter: number }> {
  const now = Date.now();
  const blockMs = policy.blockMs ?? policy.windowMs;
  const row = await db
    .prepare(
      `INSERT INTO rate_limits (key, count, window_start, blocked_until)
       VALUES (?1, 1, ?2, NULL)
       ON CONFLICT(key) DO UPDATE SET
         count = CASE
           WHEN rate_limits.blocked_until IS NOT NULL AND rate_limits.blocked_until > ?2 THEN rate_limits.count
           WHEN ?2 - rate_limits.window_start >= ?3 THEN 1
           ELSE rate_limits.count + 1
         END,
         window_start = CASE
           WHEN rate_limits.blocked_until IS NOT NULL AND rate_limits.blocked_until > ?2 THEN rate_limits.window_start
           WHEN ?2 - rate_limits.window_start >= ?3 THEN ?2
           ELSE rate_limits.window_start
         END,
         blocked_until = CASE
           WHEN rate_limits.blocked_until IS NOT NULL AND rate_limits.blocked_until > ?2 THEN rate_limits.blocked_until
           WHEN ?2 - rate_limits.window_start >= ?3 THEN NULL
           WHEN rate_limits.count + 1 > ?4 THEN ?2 + ?5
           ELSE rate_limits.blocked_until
         END
       RETURNING count, window_start, blocked_until`,
    )
    .bind(key, now, policy.windowMs, policy.max, blockMs)
    .first<RateLimitRow>();
  if (!row) return { allowed: true };
  if (row.blocked_until && row.blocked_until > now) {
    return { allowed: false, retryAfter: Math.max(1, Math.ceil((row.blocked_until - now) / 1000)) };
  }
  if (row.count > policy.max) {
    const until = row.window_start + blockMs;
    return { allowed: false, retryAfter: Math.max(1, Math.ceil(Math.max(1000, until - now) / 1000)) };
  }
  return { allowed: true };
}

/** 定时分批清理过期 sessions、过期 device_codes 和陈旧 rate_limits 记录（单次上限 500 行防 D1 超时） */
export async function cleanupAuthMaintenance(env: Pick<Env, "DB">) {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      "DELETE FROM sessions WHERE id_hash IN (SELECT id_hash FROM sessions WHERE expires_at <= ? LIMIT 500)",
    ).bind(now),
    env.DB.prepare(
      "DELETE FROM device_codes WHERE device_code_hash IN (SELECT device_code_hash FROM device_codes WHERE expires_at <= ? LIMIT 500)",
    ).bind(now),
    env.DB.prepare(
      "DELETE FROM rate_limits WHERE key IN (SELECT key FROM rate_limits WHERE window_start < ? AND (blocked_until IS NULL OR blocked_until <= ?) LIMIT 500)",
    ).bind(now - 24 * 3600_000, now),
  ]);
}
