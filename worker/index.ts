import { Hono } from "hono";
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

/** Cookie 会话状态变更请求的同源 CSRF 保护（Bearer Token 请求不受浏览器 Cookie 跨站风险影响） */
const SAFE_METHODS = new Set(["GET", "HEAD", "OPTIONS"]);
app.use("*", async (c, next) => {
  if (SAFE_METHODS.has(c.req.method)) return next();
  if (c.req.header("Authorization")?.startsWith("Bearer ")) return next();
  const expectedOrigin = new URL(c.req.url).origin;
  const origin = c.req.header("Origin");
  if (origin && origin !== expectedOrigin) {
    return c.json({ error: "跨站请求被拒绝" }, 403);
  }
  const fetchSite = c.req.header("Sec-Fetch-Site");
  if (fetchSite && fetchSite !== "same-origin" && fetchSite !== "none") {
    return c.json({ error: "跨站请求被拒绝" }, 403);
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
    ctx.waitUntil(
      Promise.allSettled([
        runDuePlans(env),
        cleanupShares(env),
        cleanupAuthMaintenance(env),
        purgeExpiredTrash(env),
        cleanupLinkMetadata(env),
        healWechatBridges(env),
        backfillAll(env),
      ]),
    );
  },
} satisfies ExportedHandler<Env>;

export { IndexWorkflow } from "./index-workflow";
export { InsightWorkflow } from "./insight-workflow";
export { WechatBridge } from "./wechat/bridge";
