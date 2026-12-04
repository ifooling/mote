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

/** 记录一次命中（失败或消耗配额）；到达阈值时写入 blocked_until */
export async function recordRateLimitHit(
  db: D1Database,
  key: string,
  policy: RateLimitPolicy,
): Promise<{ count: number; blockedUntil: number | null }> {
  const now = Date.now();
  const row = await db
    .prepare("SELECT count, window_start, blocked_until FROM rate_limits WHERE key = ?")
    .bind(key)
    .first<RateLimitRow>();
  const expired = !row || now - row.window_start >= policy.windowMs;
  const count = expired ? 1 : row.count + 1;
  const windowStart = expired ? now : row.window_start;
  const blockedUntil = count >= policy.max ? now + (policy.blockMs ?? policy.windowMs) : null;
  await db
    .prepare(
      `INSERT INTO rate_limits (key, count, window_start, blocked_until) VALUES (?, ?, ?, ?)
       ON CONFLICT(key) DO UPDATE SET
         count = excluded.count,
         window_start = excluded.window_start,
         blocked_until = excluded.blocked_until`,
    )
    .bind(key, count, windowStart, blockedUntil)
    .run();
  return { count, blockedUntil };
}

/** 认证成功后清零失败计数 */
export async function clearRateLimit(db: D1Database, key: string): Promise<void> {
  await db.prepare("DELETE FROM rate_limits WHERE key = ?").bind(key).run();
}

/** 固定窗口频控：检查并立即消耗一次配额（适用于公开匿名写入 / 轮询端点） */
export async function consumeRateLimit(
  db: D1Database,
  key: string,
  policy: RateLimitPolicy,
): Promise<{ allowed: true } | { allowed: false; retryAfter: number }> {
  const status = await checkRateLimit(db, key, policy);
  if (!status.allowed) return status;
  await recordRateLimitHit(db, key, policy);
  return { allowed: true };
}

/** 定时清理过期 sessions、过期 device_codes 和陈旧 rate_limits 记录 */
export async function cleanupAuthMaintenance(env: Pick<Env, "DB">) {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare("DELETE FROM sessions WHERE expires_at <= ?").bind(now),
    env.DB.prepare("DELETE FROM device_codes WHERE expires_at <= ?").bind(now),
    env.DB.prepare(
      "DELETE FROM rate_limits WHERE window_start < ? AND (blocked_until IS NULL OR blocked_until <= ?)",
    ).bind(now - 24 * 3600_000, now),
  ]);
}
