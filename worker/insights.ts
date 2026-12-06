import { Hono } from "hono";
import { Cron } from "croner";
import type { AppEnv, Env } from "./env";
import { requireScope, requireUser } from "./auth";
import { open, seal } from "./lib/secret-box";
import { isPlausibleApiKey, normalizeBaseUrl, normalizeModelName, sameOrigin } from "./lib/outbound-url";
import { DEFAULT_INSIGHT_MODEL, findInsightModel, isModelDeprecated } from "../shared/ai-models";
import { createMemo } from "./memo-service";
import { scheduleIndex } from "./search";
import { CLAUDE_MODEL, customModelLabel, testCustomEndpoint, getUserInsightAiConfig, reportToMarkdown, type InsightContent, type PlanConfig } from "./insight-engine";

const CADENCES = ["daily", "weekly", "monthly", "custom"] as const;
const PERSPECTIVES = ["balanced", "patterns", "actions", "questions"] as const;
const DEFAULT_WINDOW: Record<string, number> = { daily: 1, weekly: 7, monthly: 30, custom: 7 };

interface PlanRow {
  id: string;
  user_id: string;
  name: string;
  cadence: string;
  cron: string;
  timezone: string;
  scope_tags: string;
  window_days: number;
  perspective: string;
  extra_prompt: string;
  model: string;
  delivery: string;
  enabled: number;
  next_run_at: number | null;
  last_run_at: number | null;
  created_at: number;
  updated_at: number;
}

function toPlan(r: PlanRow) {
  const [minute, hour, dom, , dow] = r.cron.split(/\s+/);
  const pad = (s: string) => s.padStart(2, "0");
  return {
    id: r.id,
    name: r.name,
    cadence: r.cadence,
    cron: r.cron,
    time: r.cadence === "custom" ? null : `${pad(hour)}:${pad(minute)}`,
    weekday: r.cadence === "weekly" ? Number(dow) : null,
    monthday: r.cadence === "monthly" ? Number(dom) : null,
    timezone: r.timezone,
    scopeTags: JSON.parse(r.scope_tags) as string[],
    windowDays: r.window_days,
    perspective: r.perspective,
    extraPrompt: r.extra_prompt,
    model: r.model,
    delivery: r.delivery,
    enabled: !!r.enabled,
    nextRunAt: r.next_run_at,
    lastRunAt: r.last_run_at,
    createdAt: r.created_at,
  };
}

function planConfig(r: PlanRow): PlanConfig {
  return {
    id: r.id,
    name: r.name,
    timezone: r.timezone,
    scopeTags: JSON.parse(r.scope_tags),
    windowDays: r.window_days,
    perspective: r.perspective,
    extraPrompt: r.extra_prompt,
    model: r.model === "claude" ? "claude" : r.model === "custom" ? "custom" : "workers-ai",
  };
}

export function nextRun(cron: string, timezone: string, from = new Date()): number | null {
  return new Cron(cron, { timezone }).nextRun(from)?.getTime() ?? null;
}

class PlanError extends Error {}

/** 把界面上的输入转成库里的字段；非法时抛 PlanError */
function parsePlanInput(body: Record<string, unknown>, prev?: PlanRow) {
  const get = <T>(k: string, fallback: T): T => (body[k] === undefined ? fallback : (body[k] as T));
  const cadence = get("cadence", prev?.cadence ?? "daily");
  if (!CADENCES.includes(cadence as (typeof CADENCES)[number])) throw new PlanError("频率不正确");
  const name = String(get("name", prev?.name ?? "")).trim().slice(0, 40);
  if (!name) throw new PlanError("请填写计划名称");
  const timezone = String(get("timezone", prev?.timezone ?? "Asia/Shanghai"));
  try {
    new Intl.DateTimeFormat("en", { timeZone: timezone });
  } catch {
    throw new PlanError("时区不正确");
  }

  let cron: string;
  if (cadence === "custom") {
    cron = String(get("cron", prev?.cron ?? "")).trim();
  } else {
    const prevPlan = prev ? toPlan(prev) : null;
    const time = String(get("time", prevPlan?.time ?? "21:00"));
    const m = time.match(/^(\d{1,2}):(\d{2})$/);
    if (!m || Number(m[1]) > 23 || Number(m[2]) > 59) throw new PlanError("时间格式应为 HH:MM");
    const [h, min] = [Number(m[1]), Number(m[2])];
    if (cadence === "daily") cron = `${min} ${h} * * *`;
    else if (cadence === "weekly") {
      const wd = Number(get("weekday", prevPlan?.weekday ?? 0));
      if (!(wd >= 0 && wd <= 6)) throw new PlanError("星期不正确");
      cron = `${min} ${h} * * ${wd}`;
    } else {
      const md = Number(get("monthday", prevPlan?.monthday ?? 1));
      if (!(md >= 1 && md <= 28)) throw new PlanError("日期请选 1–28 号");
      cron = `${min} ${h} ${md} * *`;
    }
  }
  let next: number | null;
  try {
    next = nextRun(cron, timezone);
  } catch {
    throw new PlanError("cron 表达式不正确");
  }

  const scopeTags = get<unknown>("scopeTags", prev ? JSON.parse(prev.scope_tags) : []);
  if (!Array.isArray(scopeTags) || scopeTags.some((t) => typeof t !== "string")) throw new PlanError("范围标签不正确");
  const windowDays = Number(get("windowDays", prev?.window_days ?? DEFAULT_WINDOW[cadence]));
  if (!(windowDays >= 1 && windowDays <= 365)) throw new PlanError("分析窗口请填 1–365 天");
  const perspective = String(get("perspective", prev?.perspective ?? "balanced"));
  if (!PERSPECTIVES.includes(perspective as (typeof PERSPECTIVES)[number])) throw new PlanError("分析视角不正确");
  const model = String(get("model", prev?.model ?? "workers-ai"));
  if (model !== "workers-ai" && model !== "claude" && model !== "custom") throw new PlanError("模型不正确");
  const enabled = Boolean(get("enabled", prev ? !!prev.enabled : true));

  return {
    name,
    cadence,
    cron,
    timezone,
    scope_tags: JSON.stringify([...new Set(scopeTags.map((t: string) => t.trim().replace(/^#/, "")).filter(Boolean))]),
    window_days: Math.round(windowDays),
    perspective,
    extra_prompt: String(get("extraPrompt", prev?.extra_prompt ?? "")).slice(0, 1000),
    model,
    enabled: enabled ? 1 : 0,
    next_run_at: enabled ? next : null,
  };
}

/** 自定义端点的原始配置（可能是半成品：只填了地址或只填了模型），用字保存与展示 */
async function readCustomRaw(db: D1Database, userId: string) {
  const row = await db
    .prepare("SELECT custom_endpoint, custom_key_enc FROM user_settings WHERE user_id = ?")
    .bind(userId)
    .first<{ custom_endpoint: string | null; custom_key_enc: string | null }>();
  let saved: { baseUrl?: unknown; model?: unknown } = {};
  try {
    if (row?.custom_endpoint) saved = JSON.parse(row.custom_endpoint);
  } catch {
    /* 忽略损坏的配置 */
  }
  return {
    baseUrl: typeof saved.baseUrl === "string" && saved.baseUrl ? saved.baseUrl : null,
    model: typeof saved.model === "string" && saved.model ? saved.model : null,
    keyEnc: row?.custom_key_enc ?? null,
  };
}

/** 选 claude / custom 的计划要求配置齐全；缺项直接报错，不让它跑到 Workflow 里才失败 */
async function assertModelReady(db: D1Database, userId: string, model: string) {
  if (model === "claude") {
    const row = await db
      .prepare("SELECT anthropic_key_enc FROM user_settings WHERE user_id = ?")
      .bind(userId)
      .first<{ anthropic_key_enc: string | null }>();
    if (!row?.anthropic_key_enc) throw new PlanError("请先在设置 › 洞察与搜索里填写 Claude 的 API key");
    return;
  }
  if (model !== "custom") return;
  const custom = await readCustomRaw(db, userId);
  if (!custom.baseUrl) throw new PlanError("请先在设置 › 洞察与搜索里填写自定义端点的 Base URL");
  if (!custom.model) throw new PlanError("请先在设置 › 洞察与搜索里填写自定义端点的模型名");
  if (!custom.keyEnc) throw new PlanError("请先在设置 › 洞察与搜索里填写自定义端点的 API key");
}

/** 新建一条「生成中」的洞察并启动 Workflow */
export async function startInsight(env: Env, userId: string, plan: PlanConfig, now = Date.now()) {
  const id = crypto.randomUUID();
  const periodStart = now - plan.windowDays * 86400_000;
  const modelName =
    plan.model === "claude"
      ? CLAUDE_MODEL
      : plan.model === "custom"
        ? customModelLabel(await readCustomRaw(env.DB, userId))
        : (await getUserInsightAiConfig(env.DB, userId)).modelId;
  await env.DB.prepare(
    `INSERT INTO insights (id, user_id, plan_id, plan_name, status, period_start, period_end, model, created_at)
     VALUES (?, ?, ?, ?, 'generating', ?, ?, ?, ?)`,
  )
    .bind(id, userId, plan.id, plan.name, periodStart, now, modelName, now)
    .run();
  try {
    await env.INSIGHT_WORKFLOW.create({ id, params: { insightId: id, userId, plan, periodStart, periodEnd: now } });
  } catch (e) {
    await env.DB.prepare("UPDATE insights SET status = 'failed', error = ? WHERE id = ?")
      .bind(`无法启动生成任务：${e instanceof Error ? e.message : e}`, id)
      .run();
  }
  return id;
}

/** Cron：启动到期的计划，并推进 next_run_at */
export async function runDuePlans(env: Env) {
  const now = Date.now();
  const { results } = await env.DB.prepare(
    "SELECT * FROM insight_plans WHERE enabled = 1 AND next_run_at IS NOT NULL AND next_run_at <= ? LIMIT 20",
  )
    .bind(now)
    .all<PlanRow>();
  for (const plan of results) {
    let nextAt: number;
    try {
      nextAt = nextRun(plan.cron, plan.timezone);
    } catch (e) {
      console.error("insight plan invalid cron", plan.id, plan.cron, e);
      continue;
    }
    // 先推进时间，避免同一个计划被下一次 Cron 重复触发
    const res = await env.DB.prepare(
      "UPDATE insight_plans SET next_run_at = ?, last_run_at = ? WHERE id = ? AND next_run_at = ?",
    )
      .bind(nextAt, now, plan.id, plan.next_run_at)
      .run();
    if (!res.meta.changes) continue;
    try {
      await startInsight(env, plan.user_id, planConfig(plan), now);
    } catch (e) {
      console.error("insight start failed", plan.id, e);
    }
  }
}

interface InsightRow {
  id: string;
  plan_id: string | null;
  plan_name: string | null;
  status: string;
  title: string | null;
  content: string | null;
  period_start: number;
  period_end: number;
  memo_count: number;
  model: string | null;
  error: string | null;
  feedback: string | null;
  read_at: number | null;
  saved_memo_id: string | null;
  created_at: number;
  completed_at: number | null;
}

function toInsight(r: InsightRow, withContent = false) {
  return {
    id: r.id,
    planId: r.plan_id,
    planName: r.plan_name,
    status: r.status,
    title: r.title,
    periodStart: r.period_start,
    periodEnd: r.period_end,
    memoCount: r.memo_count,
    model: r.model,
    error: r.error,
    feedback: r.feedback,
    readAt: r.read_at,
    savedMemoId: r.saved_memo_id,
    createdAt: r.created_at,
    completedAt: r.completed_at,
    ...(withContent ? { content: r.content ? (JSON.parse(r.content) as InsightContent) : null } : {}),
  };
}

export async function listInsights(db: D1Database, userId: string, limit = 30) {
  const [list, unread] = await db.batch([
    db
      .prepare(
        `SELECT id, plan_id, plan_name, status, title, NULL AS content, period_start, period_end, memo_count, model, error,
                feedback, read_at, saved_memo_id, created_at, completed_at
           FROM insights WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
      )
      .bind(userId, limit),
    db.prepare("SELECT COUNT(*) AS n FROM insights WHERE user_id = ? AND status = 'ready' AND read_at IS NULL").bind(userId),
  ]);
  return {
    insights: (list.results as unknown as InsightRow[]).map((r) => toInsight(r)),
    unread: (unread.results[0] as { n: number }).n,
  };
}

export async function getInsight(db: D1Database, userId: string, id: string) {
  const row = await db.prepare("SELECT * FROM insights WHERE id = ? AND user_id = ?").bind(id, userId).first<InsightRow>();
  return row ? toInsight(row, true) : null;
}

export const insights = new Hono<AppEnv>();

insights.onError((err, c) => {
  if (err instanceof PlanError) return c.json({ error: err.message }, 400);
  throw err;
});

// ---------- 计划 ----------

insights.get("/insights/plans", requireUser, async (c) => {
  const { results } = await c.env.DB.prepare("SELECT * FROM insight_plans WHERE user_id = ? ORDER BY created_at")
    .bind(c.get("user").id)
    .all<PlanRow>();
  return c.json({ plans: results.map(toPlan) });
});

insights.post("/insights/plans", requireUser, async (c) => {
  const userId = c.get("user").id;
  const rawBody = await c.req.json().catch(() => null);
  if (!rawBody || typeof rawBody !== "object") return c.json({ error: "请求格式不对" }, 400);
  const p = parsePlanInput(rawBody);
  await assertModelReady(c.env.DB, userId, p.model);
  const id = crypto.randomUUID();
  const now = Date.now();
  // 首次创建计划且未显式选过模型的新用户：固定下当前的新默认模型，避免建完计划后被误判为旧版存量用户
  const [hasPlan, settingsRow] = await Promise.all([
    c.env.DB.prepare("SELECT 1 AS ok FROM insight_plans WHERE user_id = ? LIMIT 1").bind(userId).first<{ ok: number }>(),
    c.env.DB.prepare("SELECT auto_tags FROM user_settings WHERE user_id = ?").bind(userId).first<{ auto_tags: string | null }>(),
  ]);
  if (!hasPlan) {
    let extra: Record<string, unknown> = {};
    try {
      if (settingsRow?.auto_tags) extra = JSON.parse(settingsRow.auto_tags);
    } catch {
      /* 忽略 */
    }
    if (!extra.workersAiModel) {
      extra.workersAiModel = DEFAULT_INSIGHT_MODEL;
      extra.workersAiThinking = false;
      await c.env.DB.prepare(
        `INSERT INTO user_settings (user_id, auto_tags, updated_at) VALUES (?, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET auto_tags = excluded.auto_tags, updated_at = excluded.updated_at`,
      )
        .bind(userId, JSON.stringify(extra), now)
        .run();
    }
  }
  await c.env.DB.prepare(
    `INSERT INTO insight_plans (id, user_id, name, cadence, cron, timezone, scope_tags, window_days, perspective, extra_prompt,
       model, enabled, next_run_at, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  )
    .bind(id, userId, p.name, p.cadence, p.cron, p.timezone, p.scope_tags, p.window_days, p.perspective,
      p.extra_prompt, p.model, p.enabled, p.next_run_at, now, now)
    .run();
  const row = await c.env.DB.prepare("SELECT * FROM insight_plans WHERE id = ?").bind(id).first<PlanRow>();
  return c.json({ plan: toPlan(row!) }, 201);
});

insights.patch("/insights/plans/:id", requireUser, async (c) => {
  const userId = c.get("user").id;
  const prev = await c.env.DB.prepare("SELECT * FROM insight_plans WHERE id = ? AND user_id = ?")
    .bind(c.req.param("id"), userId)
    .first<PlanRow>();
  if (!prev) return c.json({ error: "不存在" }, 404);
  const rawBody = await c.req.json().catch(() => null);
  if (!rawBody || typeof rawBody !== "object") return c.json({ error: "请求格式不对" }, 400);
  const p = parsePlanInput(rawBody, prev);
  await assertModelReady(c.env.DB, userId, p.model);
  await c.env.DB.prepare(
    `UPDATE insight_plans SET name = ?, cadence = ?, cron = ?, timezone = ?, scope_tags = ?, window_days = ?, perspective = ?,
       extra_prompt = ?, model = ?, enabled = ?, next_run_at = ?, updated_at = ? WHERE id = ?`,
  )
    .bind(p.name, p.cadence, p.cron, p.timezone, p.scope_tags, p.window_days, p.perspective, p.extra_prompt, p.model,
      p.enabled, p.next_run_at, Date.now(), prev.id)
    .run();
  const row = await c.env.DB.prepare("SELECT * FROM insight_plans WHERE id = ?").bind(prev.id).first<PlanRow>();
  return c.json({ plan: toPlan(row!) });
});

insights.delete("/insights/plans/:id", requireUser, async (c) => {
  const res = await c.env.DB.prepare("DELETE FROM insight_plans WHERE id = ? AND user_id = ?")
    .bind(c.req.param("id"), c.get("user").id)
    .run();
  if (!res.meta.changes) return c.json({ error: "不存在" }, 404);
  return c.json({ ok: true });
});

/** 立即生成 / 试运行 */
insights.post("/insights/plans/:id/run", requireUser, async (c) => {
  const userId = c.get("user").id;
  const plan = await c.env.DB.prepare("SELECT * FROM insight_plans WHERE id = ? AND user_id = ?")
    .bind(c.req.param("id"), userId)
    .first<PlanRow>();
  if (!plan) return c.json({ error: "不存在" }, 404);
  const running = await c.env.DB.prepare(
    "SELECT id FROM insights WHERE plan_id = ? AND status = 'generating' AND created_at > ?",
  )
    .bind(plan.id, Date.now() - 30 * 60_000)
    .first<{ id: string }>();
  if (running) return c.json({ id: running.id, alreadyRunning: true });
  const cfg = planConfig(plan);
  await assertModelReady(c.env.DB, userId, cfg.model);
  return c.json({ id: await startInsight(c.env, userId, cfg) }, 201);
});

// ---------- 报告 ----------

insights.get("/insights", requireScope("insights:read"), async (c) =>
  c.json(
    await listInsights(
      c.env.DB,
      c.get("user").id,
      Math.min(Math.max(Math.trunc(Number(c.req.query("limit"))) || 30, 1), 100),
    ),
  ),
);

insights.get("/insights/:id", requireScope("insights:read"), async (c) => {
  const userId = c.get("user").id;
  const insight = await getInsight(c.env.DB, userId, c.req.param("id"));
  if (!insight) return c.json({ error: "不存在" }, 404);
  // 网页打开即标记已读；Token 调用不改变已读状态
  if (c.get("auth").kind === "session" && insight.status === "ready" && !insight.readAt) {
    await c.env.DB.prepare("UPDATE insights SET read_at = ? WHERE id = ?").bind(Date.now(), insight.id).run();
  }
  return c.json({ insight });
});

insights.post("/insights/:id/feedback", requireUser, async (c) => {
  const body = await c.req.json<{ feedback?: string | null }>().catch(() => null);
  const feedback = body?.feedback;
  if (feedback !== null && feedback !== "useful" && feedback !== "useless") return c.json({ error: "反馈不正确" }, 400);
  const res = await c.env.DB.prepare("UPDATE insights SET feedback = ? WHERE id = ? AND user_id = ?")
    .bind(feedback, c.req.param("id"), c.get("user").id)
    .run();
  if (!res.meta.changes) return c.json({ error: "不存在" }, 404);
  return c.json({ ok: true });
});

/** 存为 memo：先原子占位 saved_memo_id 再建 memo，防止双击并发产生重复笔记 */
insights.post("/insights/:id/save", requireUser, async (c) => {
  const user = c.get("user");
  const insight = await getInsight(c.env.DB, user.id, c.req.param("id"));
  if (!insight || insight.status !== "ready" || !insight.content) return c.json({ error: "报告还没有生成" }, 400);
  if (insight.savedMemoId) return c.json({ memoId: insight.savedMemoId, already: true });

  const memoId = crypto.randomUUID();
  const claim = await c.env.DB.prepare(
    "UPDATE insights SET saved_memo_id = ? WHERE id = ? AND user_id = ? AND status = 'ready' AND saved_memo_id IS NULL",
  )
    .bind(memoId, insight.id, user.id)
    .run();
  if (!claim.meta.changes) {
    const latest = await getInsight(c.env.DB, user.id, insight.id);
    if (latest?.savedMemoId) return c.json({ memoId: latest.savedMemoId, already: true });
    return c.json({ error: "报告状态已变化，请刷新重试" }, 409);
  }
  try {
    const memo = await createMemo(c.env.DB, user.id, reportToMarkdown(insight.title ?? "洞察", insight.content), "web", {
      id: memoId,
    });
    scheduleIndex(c.env, c.executionCtx, user.id, memo);
    return c.json({ memoId: memo.id }, 201);
  } catch (e) {
    // 建 memo 失败时回滚占位，允许后续重试
    await c.env.DB.prepare("UPDATE insights SET saved_memo_id = NULL WHERE id = ? AND user_id = ? AND saved_memo_id = ?")
      .bind(insight.id, user.id, memoId)
      .run()
      .catch(() => {});
    throw e;
  }
});

/** 允许删除已完成/失败记录，或卡死超过 15 分钟的僵尸 generating 记录 */
const STALE_GENERATING_MS = 15 * 60_000;

insights.delete("/insights/:id", requireUser, async (c) => {
  const res = await c.env.DB.prepare(
    "DELETE FROM insights WHERE id = ? AND user_id = ? AND (status != 'generating' OR created_at < ?)",
  )
    .bind(c.req.param("id"), c.get("user").id, Date.now() - STALE_GENERATING_MS)
    .run();
  if (!res.meta.changes) return c.json({ error: "不存在或正在生成" }, 404);
  return c.json({ ok: true });
});

// ---------- 模型设置 ----------

async function readAiSettings(db: D1Database, userId: string) {
  const [row, activeWorkersPlan, cfg, custom, usage] = await Promise.all([
    db.prepare("SELECT anthropic_key_enc, auto_tags FROM user_settings WHERE user_id = ?")
      .bind(userId)
      .first<{ anthropic_key_enc: string | null; auto_tags: string | null }>(),
    db.prepare("SELECT 1 AS ok FROM insight_plans WHERE user_id = ? AND enabled = 1 AND model = 'workers-ai' LIMIT 1")
      .bind(userId)
      .first<{ ok: number }>(),
    getUserInsightAiConfig(db, userId),
    readCustomRaw(db, userId),
    // 统计全部计划各自使用的后端，让设置页状态和「立即生成」/新建计划保持一致
    db.prepare("SELECT model, COUNT(*) AS n FROM insight_plans WHERE user_id = ? GROUP BY model")
      .bind(userId)
      .all<{ model: string; n: number }>(),
  ]);
  const hasClaudeKey = !!row?.anthropic_key_enc;
  const customReady = Boolean(custom.baseUrl && custom.model && custom.keyEnc);
  const modelDeprecated = isModelDeprecated(cfg.modelId);
  const planUsage = { workersAi: 0, claude: 0, custom: 0 };
  for (const r of usage.results) {
    if (r.model === "claude") planUsage.claude += r.n;
    else if (r.model === "custom") planUsage.custom += r.n;
    else planUsage.workersAi += r.n;
  }
  const used = (
    [
      ["workers-ai", planUsage.workersAi],
      ["claude", planUsage.claude],
      ["custom", planUsage.custom],
    ] as const
  ).filter(([, n]) => n > 0);
  const unifiedModel = used.length === 1 ? used[0][0] : null;

  // 用户手动设定的默认后端（0 个计划时也有明确选中态，新建计划会继承它）
  let savedDefault: "workers-ai" | "claude" | "custom" = "workers-ai";
  try {
    const extra = row?.auto_tags ? (JSON.parse(row.auto_tags) as { defaultInsightModel?: unknown }) : {};
    if (extra.defaultInsightModel === "claude" && hasClaudeKey) savedDefault = "claude";
    else if (extra.defaultInsightModel === "custom" && customReady) savedDefault = "custom";
  } catch {
    /* 忽略损坏的配置 */
  }
  const defaultModel = unifiedModel ?? savedDefault;

  return {
    hasClaudeKey,
    workersAiModel: cfg.modelId,
    workersAiThinking: cfg.thinking,
    claudeModel: CLAUDE_MODEL,
    /** 自定义 OpenAI 兼容端点；key 永不回显，只说有没有 */
    customBaseUrl: custom.baseUrl,
    customModel: custom.model,
    hasCustomKey: !!custom.keyEnc,
    customReady,
    /** 各后端关联的计划数 */
    planUsage,
    /** 所有计划统一用哪个后端；混合或没有计划时为 null */
    unifiedModel,
    /** 当前默认使用的后端（无计划时也会持久化，新建计划自动采用） */
    defaultModel,
    modelDeprecated,
    needsModelUpdate: Boolean(activeWorkersPlan) && modelDeprecated,
  };
}

insights.get("/settings/ai", requireUser, async (c) => {
  return c.json(await readAiSettings(c.env.DB, c.get("user").id));
});

insights.put("/settings/ai", requireUser, async (c) => {
  const userId = c.get("user").id;
  const body = await c.req.json<{
    anthropicKey?: string | null;
    workersAiModel?: string;
    workersAiThinking?: boolean;
    customBaseUrl?: string | null;
    customModel?: string | null;
    customKey?: string | null;
  }>();
  const now = Date.now();

  if (body.anthropicKey !== undefined) {
    const key = typeof body.anthropicKey === "string" ? body.anthropicKey.trim() : null;
    if (key !== null && !/^sk-ant-[\w-]{20,}$/.test(key)) return c.json({ error: "API key 格式不正确（应以 sk-ant- 开头）" }, 400);
    if (key && !c.env.ENCRYPTION_KEY) {
      return c.json({ error: "服务端尚未设置 ENCRYPTION_KEY，无法加密保存 API key（请先执行 wrangler secret put ENCRYPTION_KEY）" }, 503);
    }
    const enc = key ? await seal(c.env.ENCRYPTION_KEY, key) : null;
    await c.env.DB.prepare(
      `INSERT INTO user_settings (user_id, anthropic_key_enc, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET anthropic_key_enc = excluded.anthropic_key_enc, updated_at = excluded.updated_at`,
    )
      .bind(userId, enc, now)
      .run();
  }

  if (body.workersAiModel !== undefined || body.workersAiThinking !== undefined) {
    const row = await c.env.DB.prepare("SELECT auto_tags FROM user_settings WHERE user_id = ?")
      .bind(userId)
      .first<{ auto_tags: string | null }>();
    let extra: Record<string, unknown> = {};
    try {
      if (row?.auto_tags) extra = JSON.parse(row.auto_tags);
    } catch {
      /* 忽略损坏的配置 */
    }
    if (body.workersAiModel !== undefined) {
      const m = findInsightModel(body.workersAiModel);
      if (!m) return c.json({ error: "不支持的 Workers AI 模型" }, 400);
      extra.workersAiModel = m.id;
      if (m.thinking === "always") extra.workersAiThinking = true;
      else if (m.thinking === "none") extra.workersAiThinking = false;
    }
    if (body.workersAiThinking !== undefined) {
      const curModel = findInsightModel(typeof extra.workersAiModel === "string" ? extra.workersAiModel : undefined);
      extra.workersAiThinking = curModel?.thinking === "always" ? true : curModel?.thinking === "toggle" ? Boolean(body.workersAiThinking) : false;
    }
    await c.env.DB.prepare(
      `INSERT INTO user_settings (user_id, auto_tags, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET auto_tags = excluded.auto_tags, updated_at = excluded.updated_at`,
    )
      .bind(userId, JSON.stringify(extra), now)
      .run();
  }

  // 自定义 OpenAI 兼容端点：三个字段各自独立，缺省=不改，null/空串=清空
  if (body.customBaseUrl !== undefined || body.customModel !== undefined || body.customKey !== undefined) {
    const current = await readCustomRaw(c.env.DB, userId);
    let baseUrl = current.baseUrl;
    let model = current.model;
    let keyEnc = current.keyEnc;

    if (body.customBaseUrl !== undefined) {
      const raw = typeof body.customBaseUrl === "string" ? body.customBaseUrl.trim() : "";
      if (!raw) baseUrl = null;
      else {
        const next = normalizeBaseUrl(raw, { excludeOrigin: new URL(c.req.url).origin });
        if (!next) return c.json({ error: "Base URL 需要是 https 公网地址，且不能指向当前服务或带查询串 / 账号密码" }, 400);
        baseUrl = next;
      }
    }
    if (body.customModel !== undefined) {
      const raw = typeof body.customModel === "string" ? body.customModel.trim() : "";
      if (!raw) model = null;
      else {
        const next = normalizeModelName(raw);
        if (!next) return c.json({ error: "模型名不合法（只能包含字母数字和 . _ : / + -，例如 deepseek-chat）" }, 400);
        model = next;
      }
    }
    // 切换了不同的域名源时，不允许默默沿用旧服务商的 API key，防止凭据错发给新端点
    if (current.baseUrl && baseUrl && !sameOrigin(baseUrl, current.baseUrl) && keyEnc && body.customKey === undefined) {
      return c.json({ error: "修改了 Base URL 的域名，请同时填写新端点的 API key" }, 400);
    }
    if (body.customKey !== undefined) {
      const raw = typeof body.customKey === "string" ? body.customKey.trim() : "";
      if (!raw) keyEnc = null;
      else {
        if (!isPlausibleApiKey(raw)) return c.json({ error: "API key 不合法（8–400 个可见字符）" }, 400);
        if (!c.env.ENCRYPTION_KEY) {
          return c.json({ error: "服务端尚未设置 ENCRYPTION_KEY，无法加密保存 API key（请先执行 wrangler secret put ENCRYPTION_KEY）" }, 503);
        }
        keyEnc = await seal(c.env.ENCRYPTION_KEY, raw);
      }
    }

    const endpointJson = baseUrl || model ? JSON.stringify({ baseUrl: baseUrl ?? "", model: model ?? "" }) : null;
    await c.env.DB.prepare(
      `INSERT INTO user_settings (user_id, custom_endpoint, custom_key_enc, updated_at) VALUES (?, ?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET custom_endpoint = excluded.custom_endpoint, custom_key_enc = excluded.custom_key_enc, updated_at = excluded.updated_at`,
    )
      .bind(userId, endpointJson, keyEnc, now)
      .run();
  }

  return c.json(await readAiSettings(c.env.DB, userId));
});

/** 设为当前默认后端，并同步切换所有已有计划 */
insights.put("/settings/ai/unified-model", requireUser, async (c) => {
  const userId = c.get("user").id;
  const body = (await c.req.json().catch(() => ({}))) as { model?: unknown };
  const model = body.model;
  if (model !== "workers-ai" && model !== "claude" && model !== "custom") {
    return c.json({ error: "模型不正确" }, 400);
  }
  await assertModelReady(c.env.DB, userId, model);

  const now = Date.now();
  const row = await c.env.DB.prepare("SELECT auto_tags FROM user_settings WHERE user_id = ?")
    .bind(userId)
    .first<{ auto_tags: string | null }>();
  let extra: Record<string, unknown> = {};
  try {
    if (row?.auto_tags) extra = JSON.parse(row.auto_tags);
  } catch {
    /* 忽略损坏的配置 */
  }
  extra.defaultInsightModel = model;
  await c.env.DB.prepare(
    `INSERT INTO user_settings (user_id, auto_tags, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET auto_tags = excluded.auto_tags, updated_at = excluded.updated_at`,
  )
    .bind(userId, JSON.stringify(extra), now)
    .run();

  const res = await c.env.DB.prepare("UPDATE insight_plans SET model = ?, updated_at = ? WHERE user_id = ?")
    .bind(model, now, userId)
    .run();
  return c.json({ settings: await readAiSettings(c.env.DB, userId), updated: res.meta.changes });
});

/** 测试自定义端点：发一次极短请求，验证地址 / 模型名 / key 是否真能用 */
insights.post("/settings/ai/test-custom", requireUser, async (c) => {
  const userId = c.get("user").id;
  const body = (await c.req.json().catch(() => ({}))) as { baseUrl?: unknown; model?: unknown; key?: unknown };
  const saved = await readCustomRaw(c.env.DB, userId);

  const baseUrl = normalizeBaseUrl(typeof body.baseUrl === "string" ? body.baseUrl : saved.baseUrl ?? "", {
    excludeOrigin: new URL(c.req.url).origin,
  });
  if (!baseUrl) return c.json({ ok: false, error: "Base URL 需要是 https 公网地址" });
  const model = normalizeModelName(typeof body.model === "string" ? body.model : saved.model ?? "");
  if (!model) return c.json({ ok: false, error: "模型名不合法，例如 deepseek-chat" });

  const typed = typeof body.key === "string" ? body.key.trim() : "";
  if (typed && !isPlausibleApiKey(typed)) return c.json({ ok: false, error: "API key 不合法" });
  let apiKey = typed;
  if (!apiKey) {
    if (!saved.keyEnc) return c.json({ ok: false, error: "还没有填写 API key" });
    if (!sameOrigin(baseUrl, saved.baseUrl)) {
      return c.json({ ok: false, error: "Base URL 的域名已变更，请重新填写该端点的 API key 后再测试" });
    }
    if (!c.env.ENCRYPTION_KEY) {
      return c.json({ ok: false, error: "服务端尚未设置 ENCRYPTION_KEY，无法读取已保存的 API key" });
    }
    try {
      apiKey = await open(c.env.ENCRYPTION_KEY, saved.keyEnc);
    } catch {
      return c.json({ ok: false, error: "无法解密已保存的 API key，请重新填写并保存" });
    }
  }
  return c.json(await testCustomEndpoint({ baseUrl, model, apiKey }));
});
