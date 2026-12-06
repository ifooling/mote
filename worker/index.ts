import { Hono } from "hono";
import { getCookie } from "hono/cookie";
import type { AppEnv, Env } from "./env";
import { auth } from "./auth";
import { attachments } from "./attachments";
import { memos } from "./memos";
import { tokens } from "./tokens";
import { handleMcp } from "./mcp";
import { backfillAll } from "./search";
import { insights, runDuePlans } from "./insights";
import { wechat } from "./wechat/routes";
import { healWechatBridges } from "./wechat/bridge";
import { autoTags } from "./auto-tags";
import { usage } from "./usage";
import { statistics } from "./statistics";
import { ensureSchema } from "./migrate";
import { cleanupShares, publicSharing, sharing } from "./sharing";
import { purgeExpiredTrash } from "./cleanup";
import { cleanupLinkMetadata, linkMetadata } from "./link-metadata";
import { cleanupAuthMaintenance } from "./lib/rate-limit";
import { knowledge } from "./knowledge";

const app = new Hono<AppEnv>().basePath("/api");

/** 轻量健康探活：检查 D1 连通性，不暴露敏感信息 */
app.get("/health", async (c) => {
  try {
    await c.env.DB.prepare("SELECT 1 AS ok").first();
    return c.json({ ok: true, db: "ok", time: Date.now() });
  } catch {
    return c.json({ ok: false, db: "error", time: Date.now() }, 503);
  }
});

/** 全局安全响应头：防止 MIME 嗅探，避免分享 Token 通过 Referer 外泄 */
app.use("*", async (c, next) => {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  const path = new URL(c.req.url).pathname;
  c.header(
    "Referrer-Policy",
    path.startsWith("/api/public/shares/") ? "no-referrer" : "strict-origin-when-cross-origin",
  );
});

/** Cookie 会话状态变更请求的同源 CSRF 保护（仅无会话 Cookie 的纯 Bearer Token 请求可跳过） */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
app.use("*", async (c, next) => {
  if (SAFE_METHODS.has(c.req.method)) return next();
  const hasSessionCookie = Boolean(getCookie(c, "mote_sid"));
  const hasShareCookie = /(?:^|;\s*)mote_share_/.test(c.req.header("Cookie") ?? "");
  if (c.req.header("Authorization")?.startsWith("Bearer ") && !hasSessionCookie && !hasShareCookie) {
    return next();
  }
  const expectedOrigin = new URL(c.req.url).origin;
  const origin = c.req.header("Origin");
  if (origin) {
    if (origin !== expectedOrigin) return c.json({ error: "跨站请求被拒绝" }, 403);
    return next();
  }
  const fetchSite = c.req.header("Sec-Fetch-Site");
  if (fetchSite) {
    if (fetchSite !== "same-origin" && fetchSite !== "none") return c.json({ error: "跨站请求被拒绝" }, 403);
    return next();
  }
  // 同时缺少 Origin 和 Sec-Fetch-Site 且携带认证 Cookie 时，必须由同源 Referer 证明来源
  if (hasSessionCookie || hasShareCookie) {
    const referer = c.req.header("Referer");
    if (!referer) return c.json({ error: "跨站请求被拒绝" }, 403);
    try {
      if (new URL(referer).origin !== expectedOrigin) return c.json({ error: "跨站请求被拒绝" }, 403);
    } catch {
      return c.json({ error: "跨站请求被拒绝" }, 403);
    }
  }
  return next();
});

app.route("/auth", auth);
app.route("/", attachments);
app.route("/", tokens);
app.route("/", insights);
app.route("/", wechat);
app.route("/", autoTags);
app.route("/", usage);
app.route("/", statistics);
app.route("/", sharing);
app.route("/public", publicSharing);
app.route("/", linkMetadata);
app.route("/", knowledge);
app.route("/", memos);

app.onError((err, c) => {
  console.error(err);
  return c.json({ error: "服务器错误" }, 500);
});
app.notFound((c) => c.json({ error: "Not Found" }, 404));

export default {
  async fetch(request, env, ctx) {
    // 运行时迁移：确认表结构是这份代码需要的版本（每个 isolate 只查一次）
    await ensureSchema(env);
    const pathname = new URL(request.url).pathname;
    if (pathname === "/mcp" || pathname === "/mcp/") return handleMcp(request, env, ctx);
    return app.fetch(request, env, ctx);
  },
  async scheduled(_controller, env, ctx) {
    // 定时任务也先补齐表结构，避免“没人访问就不迁移”
    await ensureSchema(env);
    // 回收站超过 30 天的 memo 彻底删除（含 R2 文件）；补算向量只处理非隐私的活跃 memo
    const tasks: readonly [string, Promise<unknown>][] = [
      ["runDuePlans", runDuePlans(env)],
      ["cleanupShares", cleanupShares(env)],
      ["cleanupAuthMaintenance", cleanupAuthMaintenance(env)],
      ["purgeExpiredTrash", purgeExpiredTrash(env)],
      ["cleanupLinkMetadata", cleanupLinkMetadata(env)],
      ["healWechatBridges", healWechatBridges(env)],
      ["backfillAll", backfillAll(env)],
    ];
    ctx.waitUntil(
      Promise.allSettled(tasks.map(([, p]) => p)).then((results) => {
        results.forEach((res, i) => {
          if (res.status === "rejected") {
            console.error(`[cron:${tasks[i][0]}] failed`, res.reason);
          }
        });
      }),
    );
  },
} satisfies ExportedHandler<Env>;

export { IndexWorkflow } from "./index-workflow";
export { InsightWorkflow } from "./insight-workflow";
export { WechatBridge } from "./wechat/bridge";
