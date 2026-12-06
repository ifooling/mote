import { Hono, type Context } from "hono";
import { getCookie, setCookie, deleteCookie } from "hono/cookie";
import { createMiddleware } from "hono/factory";
import type { AppEnv, Scope, User } from "./env";
import { fromB64, randomToken, sha256, timingSafeEqualStr, toB64 } from "./lib/crypto";
import { findToken } from "./lib/pat";
import { checkRateLimit, clearRateLimit, clientIp, recordRateLimitHit } from "./lib/rate-limit";

const SESSION_COOKIE = "mote_sid";
const SESSION_TTL_MS = 30 * 24 * 3600 * 1000;
// Workers 的 WebCrypto 对 PBKDF2 迭代次数上限为 100000
const PBKDF2_ITERATIONS = 100_000;
// 用户不存在时执行同等成本的 PBKDF2，避免通过响应耗时枚举已注册邮箱
const DUMMY_PASSWORD_HASH =
  "pbkdf2$100000$AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

const LOGIN_IP_LIMIT = { windowMs: 15 * 60_000, max: 20, blockMs: 15 * 60_000 };
const LOGIN_ACCT_LIMIT = { windowMs: 15 * 60_000, max: 8, blockMs: 15 * 60_000 };
/** 纯账号维度限速：防止分布式 IP 池绕过单 IP+邮箱 限速对同一邮箱暴力破解 */
const LOGIN_EMAIL_LIMIT = { windowMs: 15 * 60_000, max: 15, blockMs: 15 * 60_000 };
const SETUP_IP_LIMIT = { windowMs: 15 * 60_000, max: 10, blockMs: 15 * 60_000 };
const PASSWORD_USER_LIMIT = { windowMs: 15 * 60_000, max: 8, blockMs: 15 * 60_000 };
const PASSWORD_MAX = 128;

const enc = new TextEncoder();

async function pbkdf2(password: string, salt: Uint8Array<ArrayBuffer>, iterations: number): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey("raw", enc.encode(password), "PBKDF2", false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt, iterations }, key, 256);
  return new Uint8Array(bits);
}

/** 格式：pbkdf2$<iterations>$<salt b64>$<hash b64> */
export async function hashPassword(password: string): Promise<string> {
  const salt = crypto.getRandomValues(new Uint8Array(16));
  const hash = await pbkdf2(password, salt, PBKDF2_ITERATIONS);
  return `pbkdf2$${PBKDF2_ITERATIONS}$${toB64(salt)}$${toB64(hash)}`;
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [algo, iter, salt, hash] = stored.split("$");
  if (algo !== "pbkdf2" || !iter || !salt || !hash) return false;
  const actual = await pbkdf2(password, fromB64(salt), Number(iter));
  const expected = fromB64(hash);
  if (actual.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < actual.length; i++) diff |= actual[i] ^ expected[i];
  return diff === 0;
}

function validateCredentials(email: unknown, password: unknown): string | null {
  if (typeof email !== "string" || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return "邮箱格式不正确";
  if (typeof password !== "string" || password.length < 8) return "密码至少 8 位";
  if (password.length > PASSWORD_MAX) return `密码不能超过 ${PASSWORD_MAX} 位`;
  return null;
}

async function createSession(c: Context<AppEnv>, userId: string) {
  const sid = randomToken();
  const now = Date.now();
  await c.env.DB.prepare("INSERT INTO sessions (id_hash, user_id, expires_at, created_at) VALUES (?, ?, ?, ?)")
    .bind(await sha256(sid), userId, now + SESSION_TTL_MS, now)
    .run();
  setCookie(c, SESSION_COOKIE, sid, {
    httpOnly: true,
    secure: new URL(c.req.url).protocol === "https:",
    sameSite: "Lax",
    path: "/",
    maxAge: SESSION_TTL_MS / 1000,
  });
}

async function sessionUser(c: Context<AppEnv>): Promise<User | null> {
  const sid = getCookie(c, SESSION_COOKIE);
  if (!sid) return null;
  return c.env.DB.prepare(
    `SELECT u.id, u.email, u.name, u.role, u.created_at
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.id_hash = ? AND s.expires_at > ?`,
  )
    .bind(await sha256(sid), Date.now())
    .first<User>();
}

/** 只接受登录会话（Cookie）。用于 Token 管理、修改密码等敏感操作 */
export const requireUser = createMiddleware<AppEnv>(async (c, next) => {
  const user = await sessionUser(c);
  if (!user) return c.json({ error: "未登录" }, 401);
  c.set("user", user);
  c.set("auth", { kind: "session" });
  await next();
});

/** 接受 Cookie 或 `Authorization: Bearer mote_pat_…`；Token 必须拥有 scope */
export function requireScope(scope: Scope) {
  return createMiddleware<AppEnv>(async (c, next) => {
    const header = c.req.header("Authorization");
    if (header?.startsWith("Bearer ")) {
      const found = await findToken(c.env.DB, header.slice(7).trim(), c.executionCtx);
      if (!found) return c.json({ error: "Token 无效或已过期" }, 401);
      if (!found.scopes.includes(scope)) return c.json({ error: `Token 缺少权限 ${scope}` }, 403);
      c.set("user", found.user);
      c.set("auth", { kind: "token", tokenId: found.tokenId, scopes: found.scopes });
      return next();
    }
    const user = await sessionUser(c);
    if (!user) return c.json({ error: "未登录" }, 401);
    c.set("user", user);
    c.set("auth", { kind: "session" });
    await next();
  });
}

export const auth = new Hono<AppEnv>();

/** 前端启动时调用：是否需要初始化 admin */
auth.get("/status", async (c) => {
  const row = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM users").first<{ n: number }>();
  return c.json({ needsSetup: (row?.n ?? 0) === 0, setupTokenRequired: Boolean(c.env.SETUP_TOKEN) });
});

/** 首次启动：创建 admin。仅在没有任何用户时可用 */
auth.post("/setup", async (c) => {
  const body = await c.req
    .json<{ email?: string; password?: string; name?: string; setupToken?: string }>()
    .catch(() => null);
  if (!body || typeof body !== "object") return c.json({ error: "请求格式不对" }, 400);

  const ipKey = `setup:ip:${clientIp(c)}`;
  const lim = await checkRateLimit(c.env.DB, ipKey, SETUP_IP_LIMIT);
  if (!lim.allowed) {
    c.header("Retry-After", String(lim.retryAfter));
    return c.json({ error: "尝试次数过多，请稍后再试" }, 429);
  }

  if (c.env.SETUP_TOKEN && !(await timingSafeEqualStr(String(body.setupToken ?? ""), c.env.SETUP_TOKEN))) {
    await recordRateLimitHit(c.env.DB, ipKey, SETUP_IP_LIMIT);
    return c.json({ error: "初始化口令错误" }, 403);
  }
  const err = validateCredentials(body.email, body.password);
  if (err) return c.json({ error: err }, 400);

  const id = crypto.randomUUID();
  const email = body.email!.trim().toLowerCase();
  // 用 WHERE NOT EXISTS 保证并发下也只会创建一个 admin
  const res = await c.env.DB.prepare(
    `INSERT INTO users (id, email, name, password_hash, role, created_at)
     SELECT ?, ?, ?, ?, 'admin', ? WHERE NOT EXISTS (SELECT 1 FROM users)`,
  )
    .bind(id, email, body.name?.trim() || null, await hashPassword(body.password!), Date.now())
    .run();
  if (!res.meta.changes) return c.json({ error: "已初始化，请直接登录" }, 409);

  await clearRateLimit(c.env.DB, ipKey);
  await createSession(c, id);
  return c.json({ ok: true });
});

auth.post("/login", async (c) => {
  const body = await c.req.json<{ email?: string; password?: string }>().catch(() => null);
  if (!body || typeof body !== "object") return c.json({ error: "请求格式不对" }, 400);
  const email = String(body.email ?? "").trim().toLowerCase();
  const password = String(body.password ?? "");
  const ip = clientIp(c);
  const emailHash = await sha256(email);
  const ipKey = `login:ip:${ip}`;
  const acctKey = `login:acct:${ip}:${emailHash}`;
  const emailKey = `login:email:${emailHash}`;

  const [ipLim, acctLim, emailLim] = await Promise.all([
    checkRateLimit(c.env.DB, ipKey, LOGIN_IP_LIMIT),
    checkRateLimit(c.env.DB, acctKey, LOGIN_ACCT_LIMIT),
    checkRateLimit(c.env.DB, emailKey, LOGIN_EMAIL_LIMIT),
  ]);
  if (!ipLim.allowed || !acctLim.allowed || !emailLim.allowed) {
    const retryAfter = Math.max(
      !ipLim.allowed ? ipLim.retryAfter : 0,
      !acctLim.allowed ? acctLim.retryAfter : 0,
      !emailLim.allowed ? emailLim.retryAfter : 0,
    );
    c.header("Retry-After", String(retryAfter));
    return c.json({ error: "登录尝试过多，请稍后再试" }, 429);
  }

  // 拒绝超长密码进入 10 万次 PBKDF2，避免 CPU DoS
  if (password.length > PASSWORD_MAX) {
    await Promise.all([
      recordRateLimitHit(c.env.DB, ipKey, LOGIN_IP_LIMIT),
      recordRateLimitHit(c.env.DB, acctKey, LOGIN_ACCT_LIMIT),
      recordRateLimitHit(c.env.DB, emailKey, LOGIN_EMAIL_LIMIT),
    ]);
    return c.json({ error: "邮箱或密码错误" }, 401);
  }

  const row = await c.env.DB.prepare("SELECT id, password_hash FROM users WHERE email = ?")
    .bind(email)
    .first<{ id: string; password_hash: string }>();
  const ok = row ? await verifyPassword(password, row.password_hash) : (await verifyPassword(password, DUMMY_PASSWORD_HASH), false);
  if (!row || !ok) {
    await Promise.all([
      recordRateLimitHit(c.env.DB, ipKey, LOGIN_IP_LIMIT),
      recordRateLimitHit(c.env.DB, acctKey, LOGIN_ACCT_LIMIT),
      recordRateLimitHit(c.env.DB, emailKey, LOGIN_EMAIL_LIMIT),
    ]);
    return c.json({ error: "邮箱或密码错误" }, 401);
  }
  await Promise.all([clearRateLimit(c.env.DB, acctKey), clearRateLimit(c.env.DB, emailKey)]);
  await createSession(c, row.id);
  return c.json({ ok: true });
});

auth.post("/logout", async (c) => {
  const sid = getCookie(c, SESSION_COOKIE);
  if (sid) await c.env.DB.prepare("DELETE FROM sessions WHERE id_hash = ?").bind(await sha256(sid)).run();
  deleteCookie(c, SESSION_COOKIE, { path: "/" });
  return c.json({ ok: true });
});

auth.get("/me", requireScope("memos:read"), (c) => c.json({ user: c.get("user") }));

/** 修改密码：校验当前密码，成功后让其他设备上的会话全部失效 */
auth.post("/password", requireUser, async (c) => {
  const body = await c.req.json<{ current?: string; next?: string }>().catch(() => null);
  if (!body || typeof body !== "object") return c.json({ error: "请求格式不对" }, 400);
  const user = c.get("user");
  const limKey = `password:user:${user.id}`;
  const lim = await checkRateLimit(c.env.DB, limKey, PASSWORD_USER_LIMIT);
  if (!lim.allowed) {
    c.header("Retry-After", String(lim.retryAfter));
    return c.json({ error: "密码验证失败次数过多，请稍后再试" }, 429);
  }
  if (typeof body.next !== "string" || body.next.length < 8) return c.json({ error: "新密码至少 8 位" }, 400);
  if (body.next.length > PASSWORD_MAX) return c.json({ error: `新密码不能超过 ${PASSWORD_MAX} 位` }, 400);
  const current = String(body.current ?? "");
  const row = await c.env.DB.prepare("SELECT password_hash FROM users WHERE id = ?")
    .bind(user.id)
    .first<{ password_hash: string }>();
  if (!row || current.length > PASSWORD_MAX || !(await verifyPassword(current, row.password_hash))) {
    await recordRateLimitHit(c.env.DB, limKey, PASSWORD_USER_LIMIT);
    return c.json({ error: "当前密码错误" }, 400);
  }
  await clearRateLimit(c.env.DB, limKey);
  const keep = await sha256(getCookie(c, SESSION_COOKIE) ?? "");
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE users SET password_hash = ? WHERE id = ?").bind(await hashPassword(body.next), user.id),
    c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND id_hash != ?").bind(user.id, keep),
  ]);
  return c.json({ ok: true });
});

/** 登录会话数量（不含过期的） */
auth.get("/sessions", requireUser, async (c) => {
  const row = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM sessions WHERE user_id = ? AND expires_at > ?")
    .bind(c.get("user").id, Date.now())
    .first<{ n: number }>();
  return c.json({ count: row?.n ?? 0 });
});

/** 退出其他设备：只保留当前会话 */
auth.post("/sessions/revoke-others", requireUser, async (c) => {
  const keep = await sha256(getCookie(c, SESSION_COOKIE) ?? "");
  const res = await c.env.DB.prepare("DELETE FROM sessions WHERE user_id = ? AND id_hash != ?")
    .bind(c.get("user").id, keep)
    .run();
  return c.json({ revoked: res.meta.changes });
});
