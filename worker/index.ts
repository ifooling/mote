import { Hono } from "hono";
import type { AppEnv, Env } from "./env";
import { auth } from "./auth";
import { memos } from "./memos";
import { tokens } from "./tokens";
import { handleMcp } from "./mcp";
import { backfillAll } from "./search";
import { judgeBackfill } from "./judge";
import { insights, runDuePlans } from "./insights";
import { wechat } from "./wechat/routes";
import { autoTags } from "./auto-tags";
import { usage } from "./usage";
import { ensureSchema } from "./migrate";
import { cleanupShares, publicSharing, sharing } from "./sharing";

const app = new Hono<AppEnv>().basePath("/api");

app.route("/auth", auth);
app.route("/", tokens);
app.route("/", insights);
app.route("/", wechat);
app.route("/", autoTags);
app.route("/", usage);
app.route("/", sharing);
app.route("/public", publicSharing);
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
    if (new URL(request.url).pathname === "/mcp") return handleMcp(request, env, ctx);
    return app.fetch(request, env, ctx);
  },
  async scheduled(_controller, env, ctx) {
    // 定时任务也先补齐表结构，避免“没人访问就不迁移”
    await ensureSchema(env);
    // 先判定视图，再补算向量（向量只给已判定、非隐私的 memo）
    ctx.waitUntil(
      Promise.allSettled([
        runDuePlans(env),
        cleanupShares(env),
        judgeBackfill(env).then(() => backfillAll(env)),
      ]),
    );
  },
} satisfies ExportedHandler<Env>;

export { IndexWorkflow } from "./index-workflow";
export { InsightWorkflow } from "./insight-workflow";
export { WechatBridge } from "./wechat/bridge";
