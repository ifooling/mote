// 洞察生成：取材料 → 聚类 → 分簇总结（Map）→ 汇总报告（Reduce）→ 校验引用。
// 每一步都是纯函数 + 可序列化的输入输出，便于放进 Workflow 的 step 里重试。
import { APICallError, generateText, Output, RetryError, type LanguageModel } from "ai";
import { createAnthropic } from "@ai-sdk/anthropic";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createWorkersAI } from "workers-ai-provider";
import { z } from "zod";
import type { Env } from "./env";
import { DEFAULT_INSIGHT_MODEL, findInsightModel, LEGACY_INSIGHT_MODEL } from "../shared/ai-models";
import { open } from "./lib/secret-box";
import { normalizeBaseUrl, normalizeModelName, safeAiEndpointFetch } from "./lib/outbound-url";
import { redactError } from "./lib/redact";
import { RELATED_MIN } from "./search";

// 实测（2026-10-25）：qwen3-30b-a3b 中文和结构化输出稳定、5–10 秒（将于 2026-11-20 下线）；
// qwen3.8-27b / gemma-4-26b-a4b-it 需传 enable_thinking: false 关闭默认推理，否则长输入易超时；
// deepseek-v4.1 / glm-5.3 需 Paid 套餐；gpt-oss 结构化输出偶发解析失败
export const WORKERS_AI_MODEL = LEGACY_INSIGHT_MODEL;
export const CLAUDE_MODEL = "claude-sonnet-5-5";
/** 自定义端点显式限制输出长度：既兼容 4K 上限的 OpenAI 兼容服务，也避免生成失控 */
const CUSTOM_MAX_TOKENS = 4000;
const CUSTOM_CLUSTER_MAX_TOKENS = 1200;
/** Workers AI / Claude 输出上限：避免推理模型输出冗长思维链打爆每日 Neurons 免费配额 */
const DEFAULT_REPORT_MAX_TOKENS = 6000;
const DEFAULT_CLUSTER_MAX_TOKENS = 2000;
const MAX_WINDOW = 150;
const MAX_HISTORY = 30;
const MEMO_CHARS = 500;
const COMPACT_MEMO_CHARS = 100;
const SINGLE_CLUSTER_MAX = 24;

export interface PlanConfig {
  id: string | null;
  name: string;
  timezone?: string;
  scopeTags: string[];
  windowDays: number;
  perspective: string;
  extraPrompt: string;
  model: "workers-ai" | "claude" | "custom";
}

/** 按计划配置的时区格式化为 YYYY-MM-DD；时区非法或未配置时回退 UTC */
function formatDateInTz(ts: number, timeZone?: string): string {
  if (timeZone) {
    try {
      return new Intl.DateTimeFormat("en-CA", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      }).format(new Date(ts));
    } catch {
      /* 非法时区回退 UTC */
    }
  }
  return new Date(ts).toISOString().slice(0, 10);
}

/** 自定义 OpenAI 兼容端点：地址与模型名在 user_settings.custom_endpoint，key 单独加密一列 */
export interface CustomEndpoint {
  baseUrl: string;
  model: string;
}

/** 交给模型的 memo：ref 是短编号（W1 窗口内 / H1 历史），比 UUID 更不容易抄错 */
export interface MaterialMemo {
  ref: string;
  id: string;
  createdAt: number;
  tags: string[];
  text: string;
}

export interface Material {
  window: MaterialMemo[];
  history: MaterialMemo[];
  /** 每个元素是一组 ref */
  clusters: string[][];
  feedbackHint: string;
  facts: string;
}

// ---------- 报告结构 ----------

const refs = z.array(z.string()).describe("引用的 memo 编号，如 W3、H2；至少 1 个");
const item = z.object({ title: z.string(), detail: z.string().describe("可用 Markdown：用 > 引用 memo 里的原话，用 - 或 1. 列要点或步骤，命令、代码、公式用 `行内代码` 或 ``` 代码块，**加粗**关键词；不要用标题（#）和表格；短的内容不必硬加格式"), refs });

export const ReportSchema = z.object({
  title: z.string().describe("一句话标题，不超过 20 字"),
  summary: z.string().describe("2–4 句话的总体摘要。可用 Markdown：用 > 引用 memo 里的原话，用 - 或 1. 列要点或步骤，命令、代码、公式用 `行内代码` 或 ``` 代码块，**加粗**关键词；不要用标题（#）和表格；短的内容不必硬加格式"),
  themes: z.array(item).describe("反复出现的主题（2–4 条）"),
  connections: z.array(item).describe("新的连接：近期 memo 与历史 memo、或不同主题之间的关联（0–3 条）"),
  unfinished: z.array(item).describe("想做但还没做的事、悬而未决的计划（0–3 条）"),
  questions: z
    .array(z.object({ question: z.string(), why: z.string().describe("可用 Markdown：用 > 引用 memo 里的原话，用 - 或 1. 列要点或步骤，命令、代码、公式用 `行内代码` 或 ``` 代码块，**加粗**关键词；不要用标题（#）和表格；短的内容不必硬加格式"), refs }))
    .describe("值得继续追问自己的问题（1–3 条）"),
});
export type Report = z.infer<typeof ReportSchema>;

const ClusterSchema = z.object({
  theme: z.string().describe("这组 memo 的主题，不超过 12 字"),
  points: z.array(z.object({ text: z.string(), refs })).describe("2–4 条要点"),
});
export type ClusterSummary = z.infer<typeof ClusterSchema>;

/** 校验后的报告：ref 换成真实 memo id；没有有效引用的条目被丢弃 */
export interface CheckedItem {
  title: string;
  detail: string;
  memoIds: string[];
}
export interface InsightContent {
  summary: string;
  themes: CheckedItem[];
  connections: CheckedItem[];
  unfinished: CheckedItem[];
  questions: { question: string; why: string; memoIds: string[] }[];
  memos: Record<string, { createdAt: number; excerpt: string }>;
  stats: { window: number; history: number; clusters: number; dropped: number };
}

// ---------- 取材料 ----------

function clip(s: string, n = MEMO_CHARS) {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n) + "…" : t;
}

/** 批量 IN 拉取标签映射，避免主查询 per-row 相关子查询 */
async function loadTagsByMemo(db: D1Database, memoIds: string[]): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (!memoIds.length) return map;
  const CHUNK = 80;
  for (let i = 0; i < memoIds.length; i += CHUNK) {
    const slice = memoIds.slice(i, i + CHUNK);
    const { results } = await db
      .prepare(`SELECT memo_id, tag FROM memo_tags WHERE memo_id IN (${slice.map(() => "?").join(",")})`)
      .bind(...slice)
      .all<{ memo_id: string; tag: string }>();
    for (const r of results) {
      const list = map.get(r.memo_id);
      if (list) list.push(r.tag);
      else map.set(r.memo_id, [r.tag]);
    }
  }
  return map;
}

export async function gatherMaterial(env: Env, userId: string, plan: PlanConfig, periodStart: number, periodEnd: number) {
  // 隐私 memo、归档 memo、回收站里的 memo 都不进洞察材料
  const where = ["m.user_id = ?", "m.is_private = 0", "m.archived_at IS NULL", "m.deleted_at IS NULL", "m.created_at >= ?", "m.created_at < ?"];
  const params: unknown[] = [userId, periodStart, periodEnd];
  if (plan.scopeTags.length) {
    // 祖先标签已物化进 memo_tags，等值 IN 即可覆盖子标签并高效命中索引
    where.push(
      `EXISTS (SELECT 1 FROM memo_tags t WHERE t.memo_id = m.id AND t.tag IN (${plan.scopeTags.map(() => "?").join(",")}))`,
    );
    params.push(...plan.scopeTags);
  }
  const { results } = await env.DB.prepare(
    `SELECT m.id, m.content, m.created_at
       FROM memos m WHERE ${where.join(" AND ")} ORDER BY m.created_at DESC LIMIT ?`,
  )
    .bind(...params, MAX_WINDOW)
    .all<{ id: string; content: string; created_at: number }>();
  const windowRows = results.reverse();
  const windowTags = await loadTagsByMemo(
    env.DB,
    windowRows.map((r) => r.id),
  );
  const window: MaterialMemo[] = windowRows.map((r, i) => ({
    ref: `W${i + 1}`,
    id: r.id,
    createdAt: r.created_at,
    tags: windowTags.get(r.id) ?? [],
    text: clip(r.content),
  }));

  // 用窗口内 memo 的向量分批并发召回历史上相关的 memo，缩短 gather 耗时
  const windowIds = new Set(window.map((m) => m.id));
  const scores = new Map<string, number>();
  const sample = window.slice(-20);
  const CONCURRENCY = 5;
  for (let i = 0; i < sample.length; i += CONCURRENCY) {
    const batch = sample.slice(i, i + CONCURRENCY);
    const settled = await Promise.allSettled(
      batch.map((m) => env.VECTORS.queryById(m.id, { topK: 20, filter: { userId } })),
    );
    for (const res of settled) {
      if (res.status !== "fulfilled") continue;
      for (const hit of res.value.matches) {
        if (windowIds.has(hit.id) || hit.score < RELATED_MIN) continue;
        scores.set(hit.id, Math.max(scores.get(hit.id) ?? 0, hit.score));
      }
    }
  }
  const historyIds = [...scores.entries()].sort((a, b) => b[1] - a[1]).slice(0, MAX_HISTORY).map(([id]) => id);
  let history: MaterialMemo[] = [];
  if (historyIds.length) {
    const { results: rows } = await env.DB.prepare(
      `SELECT m.id, m.content, m.created_at
         FROM memos m WHERE m.user_id = ? AND m.is_private = 0 AND m.archived_at IS NULL AND m.deleted_at IS NULL
           AND m.created_at < ? AND m.id IN (${historyIds.map(() => "?").join(",")})
        ORDER BY m.created_at`,
    )
      .bind(userId, periodStart, ...historyIds)
      .all<{ id: string; content: string; created_at: number }>();
    const historyTags = await loadTagsByMemo(
      env.DB,
      rows.map((r) => r.id),
    );
    history = rows.map((r, i) => ({
      ref: `H${i + 1}`,
      id: r.id,
      createdAt: r.created_at,
      tags: historyTags.get(r.id) ?? [],
      text: clip(r.content),
    }));
  }

  const clusters = await clusterWindow(env, window);
  const feedbackHint = await loadFeedbackHint(env, userId, plan.id);
  const facts = buildFacts(windowRows, window, plan.timezone);
  return { window, history, clusters, feedbackHint, facts } satisfies Material;
}

async function loadFeedbackHint(env: Env, userId: string, planId: string | null) {
  const { results } = await env.DB.prepare(
    `SELECT title, feedback FROM insights
      WHERE user_id = ? AND feedback IS NOT NULL AND (? IS NULL OR plan_id = ?)
      ORDER BY created_at DESC LIMIT 6`,
  )
    .bind(userId, planId, planId)
    .all<{ title: string | null; feedback: string }>();
  if (!results.length) return "";
  const liked = results.filter((r) => r.feedback === "useful").map((r) => `「${r.title}」`);
  const disliked = results.filter((r) => r.feedback === "useless").map((r) => `「${r.title}」`);
  return [
    liked.length ? `用户觉得有用的历史报告：${liked.join("、")}。` : "",
    disliked.length ? `用户觉得没用的历史报告：${disliked.join("、")}，避免类似的泛泛而谈。` : "",
  ].join("");
}

/** 客观线索：标签频次、前后半段对比、未勾选任务。数字由代码算，模型不必（也不该）自己数 */
function buildFacts(rows: { content: string; created_at: number }[], window: MaterialMemo[], timeZone?: string) {
  if (!window.length) return "";
  const day = (t: number) => formatDateInTz(t, timeZone).slice(5, 10);
  const mid = window[Math.floor(window.length / 2)].createdAt;
  const tags = new Map<string, { n: number; late: number }>();
  for (const m of window) {
    for (const t of new Set(m.tags)) {
      const e = tags.get(t) ?? { n: 0, late: 0 };
      e.n++;
      if (m.createdAt >= mid) e.late++;
      tags.set(t, e);
    }
  }
  const top = [...tags.entries()]
    .sort((a, b) => b[1].n - a[1].n)
    .slice(0, 8)
    .map(([t, e]) => `#${t} ${e.n} 条（后半段 ${e.late} 条）`);
  const open: string[] = [];
  let done = 0;
  rows.forEach((r, i) => {
    for (const line of r.content.split("\n")) {
      const m = line.match(/^\s*[-*+]\s*\[( |x|X)\]\s*(.+)$/);
      if (!m) continue;
      if (m[1] === " ") open.push(`${window[i].ref}（${day(r.created_at)}）${m[2].trim().slice(0, 60)}`);
      else done++;
    }
  });
  return [
    `共 ${window.length} 条 memo，${day(window[0].createdAt)} 至 ${day(window[window.length - 1].createdAt)}。`,
    top.length ? `高频标签：${top.join("；")}。` : "",
    open.length ? `未勾选的任务（${open.length} 项，另有 ${done} 项已完成）：\n${open.slice(0, 10).map((o) => "- " + o).join("\n")}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

// ---------- 聚类（余弦 k-means） ----------

function normalize(v: number[]) {
  const n = Math.hypot(...v) || 1;
  return v.map((x) => x / n);
}
const dot = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i], 0);

export function kmeans(vectors: number[][], k: number, iterations = 12): number[] {
  const vs = vectors.map(normalize);
  // 最远点初始化：第一个中心取第 0 个，之后每次取离现有中心最远的点
  const centers = [vs[0]];
  while (centers.length < k) {
    let best = 0;
    let bestDist = -1;
    vs.forEach((v, i) => {
      const d = 1 - Math.max(...centers.map((c) => dot(v, c)));
      if (d > bestDist) (bestDist = d), (best = i);
    });
    centers.push(vs[best]);
  }
  let assign = new Array(vs.length).fill(0);
  for (let it = 0; it < iterations; it++) {
    const next = vs.map((v) => {
      let bi = 0;
      let bs = -Infinity;
      centers.forEach((c, i) => {
        const s = dot(v, c);
        if (s > bs) (bs = s), (bi = i);
      });
      return bi;
    });
    const changed = next.some((a, i) => a !== assign[i]);
    assign = next;
    for (let c = 0; c < k; c++) {
      const members = vs.filter((_, i) => assign[i] === c);
      if (!members.length) continue;
      centers[c] = normalize(members[0].map((_, d) => members.reduce((s, m) => s + m[d], 0)));
    }
    if (!changed && it > 0) break;
  }
  return assign;
}

async function clusterWindow(env: Env, window: MaterialMemo[]): Promise<string[][]> {
  if (window.length <= SINGLE_CLUSTER_MAX) return [window.map((m) => m.ref)];
  const values = new Map<string, number[]>();
  for (let i = 0; i < window.length; i += 20) {
    const chunk = window.slice(i, i + 20).map((m) => m.id);
    for (const v of await env.VECTORS.getByIds(chunk)) if (v.values) values.set(v.id, Array.from(v.values));
  }
  const withVec = window.filter((m) => values.has(m.id));
  const without = window.filter((m) => !values.has(m.id));
  const k = Math.max(2, Math.min(6, Math.round(Math.sqrt(withVec.length / 2))));
  const clusters: string[][] = Array.from({ length: k }, () => []);
  if (withVec.length >= k) {
    const assign = kmeans(withVec.map((m) => values.get(m.id)!), k);
    withVec.forEach((m, i) => clusters[assign[i]].push(m.ref));
  } else clusters[0].push(...withVec.map((m) => m.ref));
  if (without.length) clusters.push(without.map((m) => m.ref));
  return clusters.filter((c) => c.length);
}

// ---------- 模型 ----------

/** 读取用户选择的 Workers AI 洞察模型与思考开关：
 *  - 已手动保存过：使用保存值
 *  - 未手动保存，但已有存量洞察计划（老版本升级用户）：保持 LEGACY_INSIGHT_MODEL，不静默替换，由界面提示更换
 *  - 未手动保存，且无任何洞察计划（新安装或首次使用洞察）：默认使用 DEFAULT_INSIGHT_MODEL（qwen3.8-27b）
 */
export async function getUserInsightAiConfig(db: D1Database, userId: string): Promise<{ modelId: string; thinking: boolean }> {
  const [row, hasPlan] = await Promise.all([
    db.prepare("SELECT auto_tags FROM user_settings WHERE user_id = ?")
      .bind(userId)
      .first<{ auto_tags: string | null }>(),
    db.prepare("SELECT 1 AS ok FROM insight_plans WHERE user_id = ? LIMIT 1")
      .bind(userId)
      .first<{ ok: number }>(),
  ]);
  let saved: { workersAiModel?: unknown; workersAiThinking?: unknown } = {};
  try {
    if (row?.auto_tags) saved = JSON.parse(row.auto_tags);
  } catch {
    /* 忽略损坏的配置 */
  }
  const fallback = hasPlan ? LEGACY_INSIGHT_MODEL : DEFAULT_INSIGHT_MODEL;
  const modelId =
    typeof saved.workersAiModel === "string" && findInsightModel(saved.workersAiModel)
      ? saved.workersAiModel
      : fallback;
  const info = findInsightModel(modelId);
  const thinking = info?.thinking === "always" ? true : info?.thinking === "toggle" ? saved.workersAiThinking === true : false;
  return { modelId, thinking };
}

/** 读取用户配置的自定义 OpenAI 兼容端点；未配置或数据损坏时返回 null */
export async function readCustomEndpoint(
  db: D1Database,
  userId: string,
): Promise<{ endpoint: CustomEndpoint; keyEnc: string | null } | null> {
  const row = await db
    .prepare("SELECT custom_endpoint, custom_key_enc FROM user_settings WHERE user_id = ?")
    .bind(userId)
    .first<{ custom_endpoint: string | null; custom_key_enc: string | null }>();
  if (!row?.custom_endpoint) return null;
  try {
    const parsed = JSON.parse(row.custom_endpoint) as { baseUrl?: unknown; model?: unknown };
    const baseUrl = normalizeBaseUrl(parsed.baseUrl);
    const model = normalizeModelName(parsed.model);
    if (!baseUrl || !model) return null;
    return { endpoint: { baseUrl, model }, keyEnc: row.custom_key_enc };
  } catch {
    return null;
  }
}

/** insights.model 里存的标签：带前缀才能分辨是 Workers AI 还是自定义端点 */
export function customModelLabel(endpoint: { model: string | null } | null | undefined) {
  return endpoint?.model ? `custom:${endpoint.model}` : "custom";
}

export async function getModel(
  env: Env,
  userId: string,
  choice: PlanConfig["model"],
): Promise<{ model: LanguageModel; name: string; secret?: string }> {
  const gatewayId = env.AI_GATEWAY_ID || undefined;
  if (choice === "claude") {
    const row = await env.DB.prepare("SELECT anthropic_key_enc FROM user_settings WHERE user_id = ?")
      .bind(userId)
      .first<{ anthropic_key_enc: string | null }>();
    if (!row?.anthropic_key_enc) throw new Error("还没有设置 Claude API key（设置 › 洞察与搜索）");
    const apiKey = await open(env.ENCRYPTION_KEY, row.anthropic_key_enc);
    const baseURL = gatewayId ? `${await env.AI.gateway(gatewayId).getUrl("anthropic")}/v1` : undefined;
    return { model: createAnthropic({ apiKey, baseURL })(CLAUDE_MODEL), name: CLAUDE_MODEL, secret: apiKey };
  }
  if (choice === "custom") {
    const cfg = await readCustomEndpoint(env.DB, userId);
    if (!cfg) throw new Error("自定义端点还没配置完（设置 › 洞察与搜索：Base URL / 模型 / API key）");
    if (!cfg.keyEnc) throw new Error("自定义端点还没填 API key（设置 › 洞察与搜索）");
    const apiKey = await open(env.ENCRYPTION_KEY, cfg.keyEnc);
    // 直连用户自己的服务，刻意不经 AI Gateway；开启 supportsStructuredOutputs 让支持 json_schema 的服务一次成功，
    // 不支持的端点（如 DeepSeek 返回 400）会在 generateStructured 里自动降级为提示词 JSON 解析。
    const provider = createOpenAICompatible({
      name: "custom",
      baseURL: cfg.endpoint.baseUrl,
      apiKey,
      fetch: safeAiEndpointFetch,
      supportsStructuredOutputs: true,
    });
    return {
      // @ai-sdk/openai-compatible 与 ai 可能解析到不同小版本的 @ai-sdk/provider（仅 doStream 联合类型多出 ping），运行时完全兼容
      model: provider(cfg.endpoint.model) as unknown as LanguageModel,
      name: customModelLabel(cfg.endpoint),
      secret: apiKey,
    };
  }
  const { modelId, thinking } = await getUserInsightAiConfig(env.DB, userId);
  const info = findInsightModel(modelId);
  const workersai = createWorkersAI({ binding: env.AI, ...(gatewayId ? { gateway: { id: gatewayId } } : {}) });
  const settings = info?.thinking === "toggle" ? { chat_template_kwargs: { enable_thinking: thinking } } : undefined;
  return { model: workersai(modelId as never, settings as never), name: modelId };
}

/**
 * 测试自定义端点：发一次极短请求（几十 token，消耗用户自己的额度），
 * 用来区分「三个框都填了」和「真的能用」。
 */
export async function testCustomEndpoint(
  cfg: { baseUrl: string; model: string; apiKey: string },
): Promise<{ ok: boolean; error?: string }> {
  const provider = createOpenAICompatible({
    name: "custom",
    baseURL: cfg.baseUrl,
    apiKey: cfg.apiKey,
    fetch: safeAiEndpointFetch,
  });
  try {
    await generateText({
      model: provider(cfg.model) as unknown as LanguageModel,
      prompt: "回复 OK",
      maxOutputTokens: 16,
      maxRetries: 0,
      abortSignal: AbortSignal.timeout(20_000),
    });
    return { ok: true };
  } catch (e) {
    return { ok: false, error: redactError(e, 300, [cfg.apiKey]) };
  }
}

/** 从模型输出里抠出 JSON：先去掉推理模型的 <think> 块（含未闭合块），再允许 ```json 围栏和前后废话 */
function parseLooseJson(text: string): unknown {
  const cleaned = text
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<think>[\s\S]*$/i, "")
    .trim();
  const fenced = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const body = fenced ? fenced[1] : cleaned;
  const start = body.indexOf("{");
  const end = body.lastIndexOf("}");
  if (start < 0 || end <= start) throw new Error("模型没有返回 JSON 对象");
  return JSON.parse(body.slice(start, end + 1));
}

/**
 * 结构化输出。Workers AI / Claude 走 AI SDK 原生 JSON Schema；
 * 自定义 OpenAI 兼容端点差异很大（部分不支持 json_schema 返回 400/422，或输出格式不严），
 * 所以在格式不兼容或解析失败时降级为「prompt 里写字段 + 自己解析 + zod 校验」，最多再试两次。
 */
async function generateStructured<T>(opts: {
  model: LanguageModel;
  /** 只有自定义端点允许降级；Workers AI / Claude 保持原行为，失败就报错 */
  fallback: boolean;
  system: string;
  prompt: string;
  schema: z.ZodType<T>;
  /** 降级时告诉模型要什么形状的 JSON */
  shape: string;
  maxOutputTokens?: number;
  secrets?: (string | null | undefined)[];
}): Promise<T> {
  const limits = opts.maxOutputTokens ? { maxOutputTokens: opts.maxOutputTokens } : {};
  const rethrow = (err: unknown): never => {
    if (opts.secrets?.some(Boolean)) throw new Error(redactError(err, 500, opts.secrets));
    throw err;
  };
  try {
    const { output } = await generateText({
      model: opts.model,
      system: opts.system,
      prompt: opts.prompt,
      output: Output.object({ schema: opts.schema as never }),
      maxRetries: 2,
      ...limits,
    });
    return output as T;
  } catch (first) {
    // 400 / 422 常因端点不支持 response_format: json_schema 或 strict 参数所致，允许走降级；
    // 401/403 鉴权、404 地址/模型不存在、429 限流、5xx 服务端异常或重试耗尽，换问法也没用，直接报错。
    const mayBeUnsupportedSchema =
      APICallError.isInstance(first) && (first.statusCode === 400 || first.statusCode === 422);
    if (!opts.fallback || RetryError.isInstance(first) || (APICallError.isInstance(first) && !mayBeUnsupportedSchema)) {
      rethrow(first);
    }
    const system = `${opts.system}\n\n只输出一个 JSON 对象，不要 Markdown 代码块、不要任何解释文字。字段结构：${opts.shape}`;
    let last: unknown = first;
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const { text } = await generateText({ model: opts.model, system, prompt: opts.prompt, maxRetries: 1, ...limits });
        return opts.schema.parse(parseLooseJson(text));
      } catch (e) {
        // 传输层 / 接口层错误不在降级范围内：脱敏后抛出
        if (APICallError.isInstance(e) || RetryError.isInstance(e)) rethrow(e);
        last = e;
      }
    }
    throw new Error(`自定义端点没有按结构返回结果：${redactError(last, 200, opts.secrets)}`);
  }
}

const PERSPECTIVE: Record<string, string> = {
  balanced: "各方面平衡地看。",
  patterns: "重点找反复出现的模式、习惯和情绪变化。",
  actions: "重点找想做但没做的事、可以落地的下一步。",
  questions: "重点提出能引发深入思考的问题，而不是给结论。",
};

function formatMemos(list: MaterialMemo[], maxChars = MEMO_CHARS, timeZone?: string) {
  return list
    .map((m) => {
      const d = formatDateInTz(m.createdAt, timeZone);
      const body = m.text.length > maxChars ? m.text.slice(0, maxChars) + "…" : m.text;
      return `[${m.ref}] ${d}${m.tags.length ? " " + m.tags.map((t) => "#" + t).join(" ") : ""}\n${body}`;
    })
    .join("\n\n");
}

/** Map 阶段已总结时，Reduce 阶段仅附带精简索引行（日期/标签/首句摘要），避免重复灌入全量原文导致 Token 翻倍 */
function formatCompactMemos(list: MaterialMemo[], timeZone?: string) {
  return list
    .map((m) => {
      const d = formatDateInTz(m.createdAt, timeZone);
      const tags = m.tags.length ? ` ${m.tags.map((t) => "#" + t).join(" ")}` : "";
      const summary = m.text.length > COMPACT_MEMO_CHARS ? m.text.slice(0, COMPACT_MEMO_CHARS) + "…" : m.text;
      return `[${m.ref}] ${d}${tags} | ${summary}`;
    })
    .join("\n");
}

const SYSTEM = `你是用户的个人笔记分析助手。用户用 flomo 式的短笔记（memo）记录想法、生活和工作。
你的任务是从这些 memo 里找出真正有价值的观察，帮助用户更了解自己。
规则：
- 每条结论都必须引用支撑它的 memo 编号（如 W3、H2），只能使用材料里出现过的编号，不能编造。
- 具体、克制，引用原文里的细节；不要空洞的鸡汤和泛泛的建议。
- 用中文，用第二人称「你」称呼用户。
- 正文（摘要、detail、why）可以用 Markdown，按内容需要选用，不要为了好看硬加：
  - 引用 memo 里的原话，用 > 引用块，每处不超过 2 句；
  - 并列的要点、前后变化用 - 列表；有先后顺序的步骤、下一步行动用 1. 列表；
  - memo 里出现的命令、代码、函数名、SQL、公式，用 \`行内代码\` 或 \`\`\` 代码块原样保留；
  - 关键词可以 **加粗**，一段里不超过两处；
  - 不要用标题（#）、表格、分隔线；标题字段（title、question）保持纯文本。
- 编号（W3、H2）只能放在 refs 里，不要写进 Markdown 的引用块或列表里。`;

export async function summarizeCluster(env: Env, userId: string, plan: PlanConfig, material: Material, refsInCluster: string[]) {
  const set = new Set(refsInCluster);
  const memos = material.window.filter((m) => set.has(m.ref));
  const { model, secret } = await getModel(env, userId, plan.model);
  const custom = plan.model === "custom";
  return generateStructured<ClusterSummary>({
    model,
    fallback: true,
    system: SYSTEM,
    prompt: `下面是一组内容相近的 memo。概括这组 memo 的主题和 2–4 条要点，每条要点引用对应的编号。\n\n${formatMemos(memos, MEMO_CHARS, plan.timezone)}`,
    schema: ClusterSchema,
    shape: `{"theme":"这组 memo 的主题，不超过 12 字","points":[{"text":"要点","refs":["W3"]}]}`,
    maxOutputTokens: custom ? CUSTOM_CLUSTER_MAX_TOKENS : DEFAULT_CLUSTER_MAX_TOKENS,
    secrets: [secret],
  });
}

export async function writeReport(
  env: Env,
  userId: string,
  plan: PlanConfig,
  material: Material,
  clusterSummaries: ClusterSummary[],
  period: { start: number; end: number },
) {
  const { model, name, secret } = await getModel(env, userId, plan.model);
  const fmt = (t: number) => formatDateInTz(t, plan.timezone);
  const parts = [
    `分析时段：${fmt(period.start)} 至 ${fmt(period.end)}。${plan.scopeTags.length ? `范围：${plan.scopeTags.map((t) => "#" + t).join(" ")}。` : ""}`,
    `分析视角：${PERSPECTIVE[plan.perspective] ?? PERSPECTIVE.balanced}`,
    plan.extraPrompt ? `用户的补充要求：${plan.extraPrompt}` : "",
    material.feedbackHint,
    material.facts ? `## 数据线索（代码统计，可直接引用）\n${material.facts}` : "",
    clusterSummaries.length > 1
      ? `## 各组 memo 的初步总结\n${clusterSummaries
          .map((c) => `### ${c.theme}\n${c.points.map((p) => `- ${p.text}（${p.refs.join("、")}）`).join("\n")}`)
          .join("\n\n")}`
      : "",
    clusterSummaries.length > 1
      ? `## 这段时间的 memo 索引（W 开头，供核对编号与细节）\n${formatCompactMemos(material.window, plan.timezone)}`
      : `## 这段时间的 memo（W 开头）\n${formatMemos(material.window, MEMO_CHARS, plan.timezone)}`,
    material.history.length
      ? `## 历史上相关的 memo（H 开头，用来发现「新的连接」：现在的想法和过去哪些记录呼应或矛盾）\n${formatMemos(material.history, clusterSummaries.length > 1 ? 260 : MEMO_CHARS, plan.timezone)}`
      : "",
    "请生成一份洞察报告。",
  ];
  const custom = plan.model === "custom";
  const report = await generateStructured<Report>({
    model,
    fallback: true,
    system: SYSTEM,
    prompt: parts.filter(Boolean).join("\n\n"),
    schema: ReportSchema,
    shape: `{"title":"不超过 20 字","summary":"2–4 句话","themes":[{"title":"主题","detail":"详情","refs":["W1"]}],"connections":[{"title":"","detail":"","refs":["H2"]}],"unfinished":[],"questions":[{"question":"","why":"","refs":["W2"]}]}`,
    maxOutputTokens: custom ? CUSTOM_MAX_TOKENS : DEFAULT_REPORT_MAX_TOKENS,
    secrets: [secret],
  });
  return { report, model: name };
}

const REF = String.raw`\[?[WH]\d+\]?`;
const REF_SEP = String.raw`[/、,，;；\-–~至和与及]`;
const REF_GROUP = new RegExp(String.raw`[ \t]*[（(]\s*${REF}(?:\s*${REF_SEP}\s*${REF})*\s*[）)]`, "g");
// 仅剥离方括号包裹的引用（如 [W1]、[W1, H2]），不误伤正文中裸写的 H1/H2/W1 等正常技术词
const REF_BRACKETED = new RegExp(String.raw`[ \t]*\[\s*[WH]\d+(?:\s*${REF_SEP}\s*[WH]\d+)*\s*\]`, "g");

/** 去掉正文里的引用编号（[W3]、（W1/H2）等）；引用以链接形式单独展示。
 * 正文是 Markdown，所以只清理行内的空格，不碰换行和行首缩进 */
export function stripRefs(text: string) {
  return text
    .replace(REF_GROUP, "")
    .replace(REF_BRACKETED, "")
    .replace(/[ \t]*[（(][\s\-–~、,，/]*[）)]/g, "")
    .replace(/(\S)[ \t]{2,}/g, "$1 ")
    .trim();
}

/** 把 ref 换成真实 memo id；丢弃引用无效的条目，防止模型编造 */
export function checkReport(report: Report, material: Material, clusters: number): InsightContent {
  const byRef = new Map([...material.window, ...material.history].map((m) => [m.ref.toUpperCase(), m]));
  let dropped = 0;
  const used = new Map<string, MaterialMemo>();
  const resolve = (rs: string[]) => {
    const ids: string[] = [];
    for (const raw of rs) {
      // 兼容模型把多个编号合写在一个字符串里（如 "W1, W2" / "W1、H2"）
      const tokens = raw.split(/[/、,，;；\s]+/).filter(Boolean);
      for (const r of tokens) {
        const m = byRef.get(r.trim().replace(/^\[|\]$/g, "").toUpperCase());
        if (m && !ids.includes(m.id)) ids.push(m.id), used.set(m.id, m);
      }
    }
    return ids;
  };
  const items = (list: { title: string; detail: string; refs: string[] }[]) =>
    list.flatMap((it) => {
      const memoIds = resolve(it.refs);
      if (!memoIds.length) return dropped++, [];
      return [{ title: stripRefs(it.title), detail: stripRefs(it.detail), memoIds }];
    });
  const content: InsightContent = {
    summary: stripRefs(report.summary),
    themes: items(report.themes),
    connections: items(report.connections),
    unfinished: items(report.unfinished),
    questions: report.questions.flatMap((q) => {
      const memoIds = resolve(q.refs);
      if (!memoIds.length) return dropped++, [];
      return [{ question: stripRefs(q.question), why: stripRefs(q.why), memoIds }];
    }),
    memos: {},
    stats: { window: material.window.length, history: material.history.length, clusters, dropped },
  };
  for (const [id, m] of used) content.memos[id] = { createdAt: m.createdAt, excerpt: clip(m.text, 120) };
  return content;
}

/** 把报告转成 Markdown，用于「存为 memo」（保留可点击的来源笔记引用链接） */
export function reportToMarkdown(title: string, c: InsightContent) {
  const citeLinks = (ids: string[]) => {
    const parts = ids.map((id) => {
      const meta = c.memos[id];
      const label = meta ? new Date(meta.createdAt).toISOString().slice(0, 10) : id.slice(0, 8);
      return `[${label}](/?memo=${encodeURIComponent(id)})`;
    });
    return parts.length ? `（来源：${parts.join("、")}）` : "";
  };
  const lines = [`## ${title}`, "", c.summary, ""];
  const section = (name: string, list: CheckedItem[]) => {
    if (!list.length) return;
    lines.push(`### ${name}`, "");
    for (const it of list) {
      const ref = citeLinks(it.memoIds);
      if (it.detail.includes("\n")) lines.push(`**${it.title}**${ref}`, "", it.detail, "");
      else lines.push(`- **${it.title}**：${it.detail}${ref}`);
    }
    lines.push("");
  };
  section("反复出现的主题", c.themes);
  section("新的连接", c.connections);
  section("想做未做", c.unfinished);
  if (c.questions.length) {
    lines.push("### 值得追问的问题", "");
    for (const q of c.questions) lines.push(`- ${q.question}${citeLinks(q.memoIds)}`);
    lines.push("");
  }
  lines.push("#洞察");
  return lines.join("\n");
}
