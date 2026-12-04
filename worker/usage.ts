// Cloudflare 全平台免费配额监控（基于 docs/dev/USAGE-MONITOR.md 实测设计）：
// - 复用已有 CF_ACCOUNT_ID + CF_ANALYTICS_TOKEN（Account Analytics: Read）；
// - 按资源分开查询 + Promise.allSettled 并行 + 5s 超时，单数据集不可用或失败不影响其他指标；
// - 按周期分层缓存（日指标 5 分钟，月/存储快照 30 分钟），同时保留 /api/usage/ai 向后兼容。
import { Hono } from "hono";
import type { AppEnv, Env } from "./env";
import { requireUser } from "./auth";
import { EMBED_MODEL } from "./search";
import { VISION_MODEL } from "./wechat/media";
import { INSIGHT_MODELS } from "../shared/ai-models";

const DAY_TTL = 300;
const SLOW_TTL = 1800;
const GQL_TIMEOUT_MS = 5_000;
const GQL_ENDPOINT = "https://api.cloudflare.com/client/v4/graphql";

/** Workers Free 免费额度常量（用于换算占比与预警） */
const LIMITS = {
  aiNeurons: 10_000,
  d1RowsRead: 5_000_000,
  d1RowsWritten: 100_000,
  d1Storage: 5 * 1024 * 1024 * 1024,
  vectorizeStored: 5_000_000,
  vectorizeQueried: 30_000_000,
  doDuration: 13_000,
  doRequests: 100_000,
  workflowsSteps: 3_000,
  workersRequests: 100_000,
  r2Storage: 10 * 1024 * 1024 * 1024,
  r2ClassA: 1_000_000,
  r2ClassB: 10_000_000,
} as const;

const R2_CLASS_A = new Set([
  "ListBuckets",
  "PutBucket",
  "ListObjects",
  "PutObject",
  "CopyObject",
  "CompleteMultipartUpload",
  "CreateMultipartUpload",
  "ListMultipartUploads",
  "UploadPart",
  "UploadPartCopy",
  "ListParts",
  "PutBucketEncryption",
  "PutBucketCors",
  "PutBucketLifecycleConfiguration",
  "PutObjectAcl",
]);

const R2_CLASS_B = new Set([
  "HeadBucket",
  "HeadObject",
  "GetObject",
  "UsageSummary",
  "GetBucketEncryption",
  "GetBucketLocation",
  "GetBucketCors",
  "GetBucketLifecycleConfiguration",
]);

/** modelId → 功能；没列出的模型算「其他」 */
const AI_FEATURES: { key: string; label: string; models: string[] }[] = [
  { key: "embed", label: "向量", models: [EMBED_MODEL] },
  { key: "vision", label: "图片描述", models: [VISION_MODEL] },
  { key: "insight", label: "洞察", models: INSIGHT_MODELS.map((m) => m.id) },
];

export type UsageStatus = "ok" | "stale" | "error" | "unavailable";
export type UsagePeriod = "day" | "month" | "instant";
export type UsageGroup = "ai" | "d1" | "vectorize" | "r2" | "do" | "workflows" | "workers";
export type UsageUnit =
  | "neurons"
  | "rows"
  | "dimensions"
  | "steps"
  | "requests"
  | "gbSeconds"
  | "bytes"
  | "ops";

export interface UsagePart {
  key: string;
  label: string;
  value: number;
}

export interface UsageMetric {
  key: string;
  label: string;
  group: UsageGroup;
  period: UsagePeriod;
  unit: UsageUnit;
  used: number;
  limit: number;
  own?: number;
  parts?: UsagePart[];
  status: UsageStatus;
  updatedAt: number;
  resetAt?: number;
  /** P0 核心配额在卡片默认展开；P1 归入“显示全部” */
  priority: "p0" | "p1";
}

export interface UsageSnapshot {
  plan: "free" | "paid";
  metrics: UsageMetric[];
  updatedAt: number;
  partial: boolean;
}

/** 兼容旧版 /api/usage/ai 返回结构 */
export interface AiUsage {
  total: number;
  limit: number;
  plan: "free" | "paid";
  parts: { key: string; label: string; neurons: number }[];
  resetAt: number;
  updatedAt: number;
}

function getCache(): Cache | null {
  try {
    return (caches as unknown as { default?: Cache }).default ?? null;
  } catch {
    return null;
  }
}

async function cachedGroup<T>(
  cacheKey: string,
  ttl: number,
  forceRefresh: boolean,
  ctx: { waitUntil(p: Promise<unknown>): void },
  fetcher: () => Promise<T>,
): Promise<T> {
  const cache = getCache();
  const req = new Request(`https://mote.internal/usage/v2/${cacheKey}`);
  if (cache && !forceRefresh) {
    const hit = await cache.match(req);
    if (hit) return hit.json<T>();
  }
  const data = await fetcher();
  if (cache) {
    ctx.waitUntil(
      cache
        .put(req, new Response(JSON.stringify(data), { headers: { "Cache-Control": `max-age=${ttl}` } }))
        .catch(() => {}),
    );
  }
  return data;
}

async function gql<T>(env: Env, query: string, variables: Record<string, unknown>): Promise<T> {
  const res = await fetch(GQL_ENDPOINT, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${env.CF_ANALYTICS_TOKEN}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({ query, variables: { account: env.CF_ACCOUNT_ID, ...variables } }),
    signal: AbortSignal.timeout(GQL_TIMEOUT_MS),
  });
  const body = await res.json<{ data?: { viewer?: { accounts?: T[] } }; errors?: { message: string }[] | null }>();
  if (!res.ok || body.errors?.length || !body.data?.viewer?.accounts?.[0]) {
    throw new Error(`GraphQL ${res.status}: ${body.errors?.map((e) => e.message).join("; ") ?? "no data"}`);
  }
  return body.data.viewer.accounts[0];
}

function datesUtc(now: Date) {
  const y = now.getUTCFullYear();
  const m = now.getUTCMonth();
  const d = now.getUTCDate();
  const today = now.toISOString().slice(0, 10);
  const yesterday = new Date(Date.UTC(y, m, d - 1)).toISOString().slice(0, 10);
  const monthStart = new Date(Date.UTC(y, m, 1)).toISOString().slice(0, 10);
  const dayResetAt = Date.UTC(y, m, d + 1);
  const monthResetAt = Date.UTC(y, m + 1, 1);
  return { today, yesterday, monthStart, dayResetAt, monthResetAt };
}

function errorMetric(base: Omit<UsageMetric, "used" | "status" | "updatedAt">, nowMs: number): UsageMetric {
  return { ...base, used: 0, status: "error", updatedAt: nowMs };
}

// ---------- 各资源独立数据集查询 ----------

async function fetchAiMetrics(env: Env, today: string, dayResetAt: number, nowMs: number): Promise<UsageMetric[]> {
  const data = await gql<{
    aiInferenceAdaptiveGroups: { sum: { totalNeurons: number }; dimensions: { modelId: string } }[];
  }>(
    env,
    `query($account: String!, $date: Date!) {
      viewer { accounts(filter: { accountTag: $account }) {
        aiInferenceAdaptiveGroups(limit: 1000, filter: { date: $date }) {
          sum { totalNeurons }
          dimensions { modelId }
        }
      } }
    }`,
    { date: today },
  );
  const sums = new Map<string, number>();
  for (const g of data.aiInferenceAdaptiveGroups ?? []) {
    const f = AI_FEATURES.find((item) => item.models.includes(g.dimensions.modelId));
    const key = f?.key ?? "other";
    sums.set(key, (sums.get(key) ?? 0) + (g.sum.totalNeurons ?? 0));
  }
  const parts = [...AI_FEATURES, { key: "other", label: "其他" }]
    .map((f) => ({ key: f.key, label: f.label, value: Math.round(sums.get(f.key) ?? 0) }))
    .filter((p) => p.value > 0);
  return [
    {
      key: "ai.neurons",
      label: "AI 神经元",
      group: "ai",
      period: "day",
      unit: "neurons",
      used: parts.reduce((s, p) => s + p.value, 0),
      limit: LIMITS.aiNeurons,
      parts,
      status: "ok",
      updatedAt: nowMs,
      resetAt: dayResetAt,
      priority: "p0",
    },
  ];
}

async function fetchD1DayMetrics(env: Env, today: string, dayResetAt: number, nowMs: number): Promise<UsageMetric[]> {
  const data = await gql<{
    d1AnalyticsAdaptiveGroups: { sum: { rowsRead: number; rowsWritten: number }; dimensions: { databaseId: string } }[];
  }>(
    env,
    `query($account: String!, $date: Date!) {
      viewer { accounts(filter: { accountTag: $account }) {
        d1AnalyticsAdaptiveGroups(limit: 1000, filter: { date: $date }) {
          sum { rowsRead rowsWritten }
          dimensions { databaseId }
        }
      } }
    }`,
    { date: today },
  );
  let readTotal = 0;
  let writeTotal = 0;
  let readOwn: number | undefined;
  let writeOwn: number | undefined;
  const ownId = env.MOTE_D1_ID?.trim();
  for (const g of data.d1AnalyticsAdaptiveGroups ?? []) {
    const r = g.sum.rowsRead ?? 0;
    const w = g.sum.rowsWritten ?? 0;
    readTotal += r;
    writeTotal += w;
    if (ownId && g.dimensions.databaseId === ownId) {
      readOwn = (readOwn ?? 0) + r;
      writeOwn = (writeOwn ?? 0) + w;
    }
  }
  return [
    {
      key: "d1.rowsRead",
      label: "D1 行读",
      group: "d1",
      period: "day",
      unit: "rows",
      used: Math.round(readTotal),
      limit: LIMITS.d1RowsRead,
      ...(ownId ? { own: Math.round(readOwn ?? 0) } : {}),
      status: "ok",
      updatedAt: nowMs,
      resetAt: dayResetAt,
      priority: "p0",
    },
    {
      key: "d1.rowsWritten",
      label: "D1 行写",
      group: "d1",
      period: "day",
      unit: "rows",
      used: Math.round(writeTotal),
      limit: LIMITS.d1RowsWritten,
      ...(ownId ? { own: Math.round(writeOwn ?? 0) } : {}),
      status: "ok",
      updatedAt: nowMs,
      resetAt: dayResetAt,
      priority: "p0",
    },
  ];
}

async function fetchD1StorageMetrics(env: Env, yesterday: string, nowMs: number): Promise<UsageMetric[]> {
  const data = await gql<{
    d1StorageAdaptiveGroups: { max: { databaseSizeBytes: number }; dimensions: { databaseId: string; date: string } }[];
  }>(
    env,
    `query($account: String!, $yesterday: Date!) {
      viewer { accounts(filter: { accountTag: $account }) {
        d1StorageAdaptiveGroups(limit: 1000, filter: { date_geq: $yesterday }) {
          max { databaseSizeBytes }
          dimensions { databaseId date }
        }
      } }
    }`,
    { yesterday },
  );
  // 按 databaseId 取最新一天快照，避免把多天快照相加
  const latest = new Map<string, { date: string; bytes: number }>();
  for (const g of data.d1StorageAdaptiveGroups ?? []) {
    const id = g.dimensions.databaseId;
    const prev = latest.get(id);
    if (!prev || g.dimensions.date >= prev.date) {
      latest.set(id, { date: g.dimensions.date, bytes: g.max.databaseSizeBytes ?? 0 });
    }
  }
  const ownId = env.MOTE_D1_ID?.trim();
  let total = 0;
  for (const v of latest.values()) total += v.bytes;
  return [
    {
      key: "d1.storage",
      label: "D1 存储",
      group: "d1",
      period: "instant",
      unit: "bytes",
      used: Math.round(total),
      limit: LIMITS.d1Storage,
      ...(ownId ? { own: Math.round(latest.get(ownId)?.bytes ?? 0) } : {}),
      status: "ok",
      updatedAt: nowMs,
      priority: "p1",
    },
  ];
}

async function fetchDoDayMetrics(env: Env, today: string, dayResetAt: number, nowMs: number): Promise<UsageMetric[]> {
  const data = await gql<{
    durableObjectsInvocationsAdaptiveGroups: { sum: { requests: number }; dimensions: { scriptName: string } }[];
    durableObjectsPeriodicGroups: { sum: { duration: number }; dimensions: { name: string } }[];
  }>(
    env,
    `query($account: String!, $date: Date!) {
      viewer { accounts(filter: { accountTag: $account }) {
        durableObjectsInvocationsAdaptiveGroups(limit: 1000, filter: { date: $date }) {
          sum { requests }
          dimensions { scriptName }
        }
        durableObjectsPeriodicGroups(limit: 1000, filter: { date: $date }) {
          sum { duration }
          dimensions { name }
        }
      } }
    }`,
    { date: today },
  );
  const workerName = env.MOTE_WORKER_NAME?.trim() || "mote";
  let reqTotal = 0;
  let reqOwn = 0;
  for (const g of data.durableObjectsInvocationsAdaptiveGroups ?? []) {
    const n = g.sum.requests ?? 0;
    reqTotal += n;
    if (g.dimensions.scriptName === workerName) reqOwn += n;
  }
  const byName = new Map<string, number>();
  let durationTotal = 0;
  for (const g of data.durableObjectsPeriodicGroups ?? []) {
    const dur = g.sum.duration ?? 0;
    durationTotal += dur;
    const name = g.dimensions.name || "default";
    byName.set(name, (byName.get(name) ?? 0) + dur);
  }
  const durParts: UsagePart[] = [...byName.entries()]
    .map(([label, value]) => ({ key: label, label, value: Math.round(value) }))
    .filter((p) => p.value > 0)
    .sort((a, b) => b.value - a.value)
    .slice(0, 5);

  return [
    {
      key: "do.duration",
      label: "DO 时长",
      group: "do",
      period: "day",
      unit: "gbSeconds",
      used: Math.round(durationTotal),
      limit: LIMITS.doDuration,
      parts: durParts.length ? durParts : undefined,
      status: "ok",
      updatedAt: nowMs,
      resetAt: dayResetAt,
      priority: "p0",
    },
    {
      key: "do.requests",
      label: "DO 请求",
      group: "do",
      period: "day",
      unit: "requests",
      used: Math.round(reqTotal),
      limit: LIMITS.doRequests,
      own: Math.round(reqOwn),
      status: "ok",
      updatedAt: nowMs,
      resetAt: dayResetAt,
      priority: "p0",
    },
  ];
}

async function fetchVectorizeStorageMetrics(env: Env, yesterday: string, nowMs: number): Promise<UsageMetric[]> {
  const data = await gql<{
    vectorizeV2StorageAdaptiveGroups: {
      max: { storedVectorDimensions: number; vectorCount: number };
      dimensions: { indexName: string; date: string };
    }[];
  }>(
    env,
    `query($account: String!, $yesterday: Date!) {
      viewer { accounts(filter: { accountTag: $account }) {
        vectorizeV2StorageAdaptiveGroups(limit: 1000, filter: { date_geq: $yesterday }) {
          max { storedVectorDimensions vectorCount }
          dimensions { indexName date }
        }
      } }
    }`,
    { yesterday },
  );
  const latest = new Map<string, { date: string; dims: number }>();
  for (const g of data.vectorizeV2StorageAdaptiveGroups ?? []) {
    const name = g.dimensions.indexName;
    const prev = latest.get(name);
    if (!prev || g.dimensions.date >= prev.date) {
      latest.set(name, { date: g.dimensions.date, dims: g.max.storedVectorDimensions ?? 0 });
    }
  }
  let total = 0;
  const parts: UsagePart[] = [];
  for (const [name, v] of latest.entries()) {
    total += v.dims;
    if (v.dims > 0) parts.push({ key: name, label: name, value: Math.round(v.dims) });
  }
  parts.sort((a, b) => b.value - a.value);
  return [
    {
      key: "vectorize.stored",
      label: "向量存储",
      group: "vectorize",
      period: "instant",
      unit: "dimensions",
      used: Math.round(total),
      limit: LIMITS.vectorizeStored,
      own: Math.round(latest.get("mote-memos")?.dims ?? 0),
      parts: parts.length ? parts : undefined,
      status: "ok",
      updatedAt: nowMs,
      priority: "p0",
    },
  ];
}

async function fetchVectorizeQueryMetrics(
  env: Env,
  monthStart: string,
  today: string,
  monthResetAt: number,
  nowMs: number,
): Promise<UsageMetric[]> {
  const data = await gql<{
    vectorizeV2QueriesAdaptiveGroups: {
      sum: { queriedVectorDimensions: number };
      dimensions: { indexName: string; requestStatus: string; datetimeHour: string };
    }[];
  }>(
    env,
    `query($account: String!, $monthStart: Date!, $today: Date!) {
      viewer { accounts(filter: { accountTag: $account }) {
        vectorizeV2QueriesAdaptiveGroups(limit: 5000, filter: { date_geq: $monthStart, date_leq: $today }) {
          sum { queriedVectorDimensions }
          dimensions { indexName requestStatus datetimeHour }
        }
      } }
    }`,
    { monthStart, today },
  );
  let total = 0;
  let own = 0;
  for (const g of data.vectorizeV2QueriesAdaptiveGroups ?? []) {
    const dims = g.sum.queriedVectorDimensions ?? 0;
    total += dims;
    if (g.dimensions.indexName === "mote-memos") own += dims;
  }
  return [
    {
      key: "vectorize.queried",
      label: "向量检索",
      group: "vectorize",
      period: "month",
      unit: "dimensions",
      used: Math.round(total),
      limit: LIMITS.vectorizeQueried,
      own: Math.round(own),
      status: "ok",
      updatedAt: nowMs,
      resetAt: monthResetAt,
      priority: "p0",
    },
  ];
}

async function fetchWorkflowsDayMetrics(env: Env, today: string, dayResetAt: number, nowMs: number): Promise<UsageMetric[]> {
  const data = await gql<{
    workflowsAdaptiveGroups: { count: number; dimensions: { workflowName: string; eventType: string } }[];
  }>(
    env,
    `query($account: String!, $date: Date!) {
      viewer { accounts(filter: { accountTag: $account }) {
        workflowsAdaptiveGroups(limit: 5000, filter: { date: $date }) {
          count
          dimensions { workflowName eventType }
        }
      } }
    }`,
    { date: today },
  );
  const rows = data.workflowsAdaptiveGroups ?? [];
  // 部分账户该数据集无返回，按 unavailable 降级而非误报 0
  if (!rows.length) {
    return [
      {
        key: "workflows.steps",
        label: "工作流步骤",
        group: "workflows",
        period: "day",
        unit: "steps",
        used: 0,
        limit: LIMITS.workflowsSteps,
        status: "unavailable",
        updatedAt: nowMs,
        resetAt: dayResetAt,
        priority: "p0",
      },
    ];
  }
  let total = 0;
  let own = 0;
  for (const g of rows) {
    if (g.dimensions.eventType !== "STEP_START") continue;
    total += g.count ?? 0;
    if (g.dimensions.workflowName === "mote-index" || g.dimensions.workflowName === "mote-insight") {
      own += g.count ?? 0;
    }
  }
  return [
    {
      key: "workflows.steps",
      label: "工作流步骤",
      group: "workflows",
      period: "day",
      unit: "steps",
      used: Math.round(total),
      limit: LIMITS.workflowsSteps,
      own: Math.round(own),
      status: "ok",
      updatedAt: nowMs,
      resetAt: dayResetAt,
      priority: "p0",
    },
  ];
}

async function fetchWorkersDayMetrics(env: Env, today: string, dayResetAt: number, nowMs: number): Promise<UsageMetric[]> {
  const data = await gql<{
    workersOverviewRequestsAdaptiveGroups: { count: number; dimensions: { scriptName: string } }[];
  }>(
    env,
    `query($account: String!, $date: Date!) {
      viewer { accounts(filter: { accountTag: $account }) {
        workersOverviewRequestsAdaptiveGroups(limit: 1000, filter: { date: $date }) {
          count
          dimensions { scriptName }
        }
      } }
    }`,
    { date: today },
  );
  const workerName = env.MOTE_WORKER_NAME?.trim() || "mote";
  let total = 0;
  let own = 0;
  const parts: UsagePart[] = [];
  for (const g of data.workersOverviewRequestsAdaptiveGroups ?? []) {
    const n = g.count ?? 0;
    total += n;
    if (g.dimensions.scriptName === workerName) own += n;
    if (n > 0) parts.push({ key: g.dimensions.scriptName, label: g.dimensions.scriptName, value: Math.round(n) });
  }
  parts.sort((a, b) => b.value - a.value);
  return [
    {
      key: "workers.requests",
      label: "Workers 请求",
      group: "workers",
      period: "day",
      unit: "requests",
      used: Math.round(total),
      limit: LIMITS.workersRequests,
      own: Math.round(own),
      parts: parts.slice(0, 5),
      status: "ok",
      updatedAt: nowMs,
      resetAt: dayResetAt,
      priority: "p1",
    },
  ];
}

async function fetchR2Metrics(
  env: Env,
  yesterday: string,
  monthStart: string,
  today: string,
  monthResetAt: number,
  nowMs: number,
): Promise<UsageMetric[]> {
  const data = await gql<{
    r2StorageAdaptiveGroups: {
      max: { payloadSize: number; metadataSize: number };
      dimensions: { bucketName: string; date: string };
    }[];
    r2OperationsAdaptiveGroups: { sum: { requests: number }; dimensions: { actionType: string } }[];
  }>(
    env,
    `query($account: String!, $yesterday: Date!, $monthStart: Date!, $today: Date!) {
      viewer { accounts(filter: { accountTag: $account }) {
        r2StorageAdaptiveGroups(limit: 1000, filter: { date_geq: $yesterday }) {
          max { payloadSize metadataSize }
          dimensions { bucketName date }
        }
        r2OperationsAdaptiveGroups(limit: 5000, filter: { date_geq: $monthStart, date_leq: $today }) {
          sum { requests }
          dimensions { actionType }
        }
      } }
    }`,
    { yesterday, monthStart, today },
  );
  const latest = new Map<string, { date: string; bytes: number }>();
  for (const g of data.r2StorageAdaptiveGroups ?? []) {
    const name = g.dimensions.bucketName;
    const bytes = (g.max.payloadSize ?? 0) + (g.max.metadataSize ?? 0);
    const prev = latest.get(name);
    if (!prev || g.dimensions.date >= prev.date) latest.set(name, { date: g.dimensions.date, bytes });
  }
  let storageTotal = 0;
  for (const v of latest.values()) storageTotal += v.bytes;

  let classA = 0;
  let classB = 0;
  for (const g of data.r2OperationsAdaptiveGroups ?? []) {
    const n = g.sum.requests ?? 0;
    if (R2_CLASS_A.has(g.dimensions.actionType)) classA += n;
    else if (R2_CLASS_B.has(g.dimensions.actionType)) classB += n;
  }

  return [
    {
      key: "r2.storage",
      label: "R2 存储",
      group: "r2",
      period: "instant",
      unit: "bytes",
      used: Math.round(storageTotal),
      limit: LIMITS.r2Storage,
      own: Math.round(latest.get("mote-media")?.bytes ?? 0),
      status: "ok",
      updatedAt: nowMs,
      priority: "p1",
    },
    {
      key: "r2.classA",
      label: "R2 写入操作 (A)",
      group: "r2",
      period: "month",
      unit: "ops",
      used: Math.round(classA),
      limit: LIMITS.r2ClassA,
      status: "ok",
      updatedAt: nowMs,
      resetAt: monthResetAt,
      priority: "p1",
    },
    {
      key: "r2.classB",
      label: "R2 读取操作 (B)",
      group: "r2",
      period: "month",
      unit: "ops",
      used: Math.round(classB),
      limit: LIMITS.r2ClassB,
      status: "ok",
      updatedAt: nowMs,
      resetAt: monthResetAt,
      priority: "p1",
    },
  ];
}

async function loadUsageSnapshot(
  env: Env,
  ctx: { waitUntil(p: Promise<unknown>): void },
  forceRefresh = false,
): Promise<UsageSnapshot> {
  const now = new Date();
  const nowMs = now.getTime();
  const { today, yesterday, monthStart, dayResetAt, monthResetAt } = datesUtc(now);
  const plan: "free" | "paid" = env.CF_PLAN === "paid" || env.AI_PLAN === "paid" ? "paid" : "free";

  const tasks: {
    promise: Promise<UsageMetric[]>;
    fallback: () => UsageMetric[];
  }[] = [
    {
      promise: cachedGroup(`ai/${today}`, DAY_TTL, forceRefresh, ctx, () =>
        fetchAiMetrics(env, today, dayResetAt, nowMs),
      ),
      fallback: () => [
        errorMetric(
          { key: "ai.neurons", label: "AI 神经元", group: "ai", period: "day", unit: "neurons", limit: LIMITS.aiNeurons, resetAt: dayResetAt, priority: "p0" },
          nowMs,
        ),
      ],
    },
    {
      promise: cachedGroup(`d1-day/${today}`, DAY_TTL, forceRefresh, ctx, () =>
        fetchD1DayMetrics(env, today, dayResetAt, nowMs),
      ),
      fallback: () => [
        errorMetric(
          { key: "d1.rowsRead", label: "D1 行读", group: "d1", period: "day", unit: "rows", limit: LIMITS.d1RowsRead, resetAt: dayResetAt, priority: "p0" },
          nowMs,
        ),
        errorMetric(
          { key: "d1.rowsWritten", label: "D1 行写", group: "d1", period: "day", unit: "rows", limit: LIMITS.d1RowsWritten, resetAt: dayResetAt, priority: "p0" },
          nowMs,
        ),
      ],
    },
    {
      promise: cachedGroup(`do-day/${today}`, DAY_TTL, forceRefresh, ctx, () =>
        fetchDoDayMetrics(env, today, dayResetAt, nowMs),
      ),
      fallback: () => [
        errorMetric(
          { key: "do.duration", label: "DO 时长", group: "do", period: "day", unit: "gbSeconds", limit: LIMITS.doDuration, resetAt: dayResetAt, priority: "p0" },
          nowMs,
        ),
        errorMetric(
          { key: "do.requests", label: "DO 请求", group: "do", period: "day", unit: "requests", limit: LIMITS.doRequests, resetAt: dayResetAt, priority: "p0" },
          nowMs,
        ),
      ],
    },
    {
      promise: cachedGroup(`workflows-day/${today}`, DAY_TTL, forceRefresh, ctx, () =>
        fetchWorkflowsDayMetrics(env, today, dayResetAt, nowMs),
      ),
      fallback: () => [
        errorMetric(
          { key: "workflows.steps", label: "工作流步骤", group: "workflows", period: "day", unit: "steps", limit: LIMITS.workflowsSteps, resetAt: dayResetAt, priority: "p0" },
          nowMs,
        ),
      ],
    },
    {
      promise: cachedGroup(`workers-day/${today}`, DAY_TTL, forceRefresh, ctx, () =>
        fetchWorkersDayMetrics(env, today, dayResetAt, nowMs),
      ),
      fallback: () => [
        errorMetric(
          { key: "workers.requests", label: "Workers 请求", group: "workers", period: "day", unit: "requests", limit: LIMITS.workersRequests, resetAt: dayResetAt, priority: "p1" },
          nowMs,
        ),
      ],
    },
    {
      promise: cachedGroup(`vec-storage/${today}`, SLOW_TTL, forceRefresh, ctx, () =>
        fetchVectorizeStorageMetrics(env, yesterday, nowMs),
      ),
      fallback: () => [
        errorMetric(
          { key: "vectorize.stored", label: "向量存储", group: "vectorize", period: "instant", unit: "dimensions", limit: LIMITS.vectorizeStored, priority: "p0" },
          nowMs,
        ),
      ],
    },
    {
      promise: cachedGroup(`d1-storage/${today}`, SLOW_TTL, forceRefresh, ctx, () =>
        fetchD1StorageMetrics(env, yesterday, nowMs),
      ),
      fallback: () => [
        errorMetric(
          { key: "d1.storage", label: "D1 存储", group: "d1", period: "instant", unit: "bytes", limit: LIMITS.d1Storage, priority: "p1" },
          nowMs,
        ),
      ],
    },
    {
      promise: cachedGroup(`vec-query/${today}`, SLOW_TTL, forceRefresh, ctx, () =>
        fetchVectorizeQueryMetrics(env, monthStart, today, monthResetAt, nowMs),
      ),
      fallback: () => [
        errorMetric(
          { key: "vectorize.queried", label: "向量检索", group: "vectorize", period: "month", unit: "dimensions", limit: LIMITS.vectorizeQueried, resetAt: monthResetAt, priority: "p0" },
          nowMs,
        ),
      ],
    },
  ];

  if (env.MEDIA) {
    tasks.push({
      promise: cachedGroup(`r2/${today}`, SLOW_TTL, forceRefresh, ctx, () =>
        fetchR2Metrics(env, yesterday, monthStart, today, monthResetAt, nowMs),
      ),
      fallback: () => [
        errorMetric(
          { key: "r2.storage", label: "R2 存储", group: "r2", period: "instant", unit: "bytes", limit: LIMITS.r2Storage, priority: "p1" },
          nowMs,
        ),
        errorMetric(
          { key: "r2.classA", label: "R2 写入操作 (A)", group: "r2", period: "month", unit: "ops", limit: LIMITS.r2ClassA, resetAt: monthResetAt, priority: "p1" },
          nowMs,
        ),
        errorMetric(
          { key: "r2.classB", label: "R2 读取操作 (B)", group: "r2", period: "month", unit: "ops", limit: LIMITS.r2ClassB, resetAt: monthResetAt, priority: "p1" },
          nowMs,
        ),
      ],
    });
  }

  const settled = await Promise.allSettled(tasks.map((t) => t.promise));
  const metrics: UsageMetric[] = [];
  let partial = false;
  settled.forEach((res, i) => {
    if (res.status === "fulfilled") {
      metrics.push(...res.value);
      if (res.value.some((m) => m.status === "error")) partial = true;
    } else {
      console.warn("usage dataset failed", i, res.reason);
      metrics.push(...tasks[i].fallback());
      partial = true;
    }
  });

  const latestAt = metrics.reduce((acc, m) => Math.max(acc, m.updatedAt), nowMs);
  return { plan, metrics, updatedAt: latestAt, partial };
}

export const usage = new Hono<AppEnv>();

/** 全平台 Cloudflare 免费配额快照（仅 admin，未配置 Token 返回 usage: null） */
usage.get("/usage", requireUser, async (c) => {
  if (c.get("user").role !== "admin") return c.json({ error: "无权限" }, 403);
  if (!c.env.CF_ACCOUNT_ID || !c.env.CF_ANALYTICS_TOKEN) return c.json({ usage: null });
  const forceRefresh = c.req.query("refresh") === "1";
  const snapshot = await loadUsageSnapshot(c.env, c.executionCtx, forceRefresh);
  return c.json({ usage: snapshot });
});

/** 兼容旧版：仅返回 AI neurons 用量（复用同一份 ai 数据集与缓存） */
usage.get("/usage/ai", requireUser, async (c) => {
  if (c.get("user").role !== "admin") return c.json({ error: "无权限" }, 403);
  if (!c.env.CF_ACCOUNT_ID || !c.env.CF_ANALYTICS_TOKEN) return c.json({ usage: null });
  const now = new Date();
  const { today, dayResetAt } = datesUtc(now);
  const [ai] = await cachedGroup(`ai/${today}`, DAY_TTL, c.req.query("refresh") === "1", c.executionCtx, () =>
    fetchAiMetrics(c.env, today, dayResetAt, now.getTime()),
  );
  const data: AiUsage = {
    total: ai.used,
    limit: ai.limit,
    plan: c.env.CF_PLAN === "paid" || c.env.AI_PLAN === "paid" ? "paid" : "free",
    parts: (ai.parts ?? []).map((p) => ({ key: p.key, label: p.label, neurons: p.value })),
    resetAt: ai.resetAt ?? dayResetAt,
    updatedAt: ai.updatedAt,
  };
  return c.json({ usage: data });
});
