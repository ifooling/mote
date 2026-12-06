// 混合检索：D1 FTS5（先切词）+ Workers AI bge-m3 向量（Vectorize），用 RRF 按名次融合。
import { queryTerms, segmentWords } from "../shared/segment";
import { extractTags } from "../shared/tags";
import { combineFilterNodes, isEmptyFilterNode, type FilterNode } from "../shared/filter";
import type { Env } from "./env";
import { sha256 } from "./lib/crypto";
import { compileFilter } from "./filter-compiler";
import {
  escapeLike,
  hydrateMemos,
  LIVE_SQL,
  MASKED_SQL,
  MemoError,
  SELECT_MEMO,
  TOKEN_VISIBLE_SQL,
  type Memo,
  type MemoRow,
  type MemoSort,
  type Visibility,
} from "./memo-service";

export const EMBED_MODEL = "@cf/baai/bge-m3";
const RRF_K = 60;
/** 关键词略高于语义权重，避免精确命中被泛语义结果压过 */
const KEYWORD_RRF_WEIGHT = 1.25;
const SEMANTIC_RRF_WEIGHT = 1.0;
const CANDIDATES = 30;
/** 携带标签 / 视图 / 语法过滤时放大语义候选池，降低后置过滤导致的漏召回 */
const FILTERED_SEMANTIC_CANDIDATES = 50;
// bge-m3 的 cosine 分数：无关文本通常在 0.3–0.45，低于阈值的语义结果丢弃
export const SEMANTIC_MIN = 0.53;
export const RELATED_MIN = 0.55;
const EMBED_MAX_CHARS = 2000;

export type SearchMode = "hybrid" | "keyword" | "semantic";
export type SearchSort = "relevance" | "time";
export interface Match {
  keywordRank?: number;
  semanticScore?: number;
}

/** 去掉 Markdown 语法，保留可读文字；用于全文索引和算向量 */
export function plainText(content: string): string {
  return content
    .replace(/```[a-zA-Z0-9_-]*\n?/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^\s{0,3}(#{1,6}\s+|>\s?|[-*+]\s+(\[[ xX]\]\s+)?|\d+\.\s+)/gm, "")
    .replace(/[*_~`|]+/g, " ")
    .replace(/(^|\s)#(?=\S)/g, "$1")
    .replace(/\s+/g, " ")
    .trim();
}

/** 算向量的文本：标签拼在前面 */
export function embedText(content: string): string {
  const tags = extractTags(content);
  const body = plainText(content);
  return ((tags.length ? `标签：${tags.join(" ")}\n` : "") + body).slice(0, EMBED_MAX_CHARS);
}

/** 写入 FTS 的语句（先删后插），和 memo 写入放在同一个 batch 里 */
export function ftsStatements(db: D1Database, memoId: string, userId: string, content: string) {
  return [
    db.prepare("DELETE FROM memos_fts WHERE memo_id = ?").bind(memoId),
    db
      .prepare("INSERT INTO memos_fts (body, memo_id, user_id) VALUES (?, ?, ?)")
      .bind(segmentWords(plainText(content)).join(" "), memoId, userId),
  ];
}

/** 同 ftsStatements，但只在 memo 仍然正常、未归档且不是隐私时生效（后台任务写入时 memo 可能刚被标为隐私、归档或进回收站） */
function publicFtsStatements(db: D1Database, memoId: string, userId: string, content: string) {
  const guard = "EXISTS (SELECT 1 FROM memos WHERE id = ? AND is_private = 0 AND archived_at IS NULL AND deleted_at IS NULL)";
  return [
    db.prepare(`DELETE FROM memos_fts WHERE memo_id = ? AND ${guard}`).bind(memoId, memoId),
    db
      .prepare(`INSERT INTO memos_fts (body, memo_id, user_id) SELECT ?, ?, ? WHERE ${guard}`)
      .bind(segmentWords(plainText(content)).join(" "), memoId, userId, memoId),
  ];
}

/** 读取单条 memo 的附件描述拼串，供同步写 FTS 时保留图片描述与语音转写 */
export async function attachmentDescriptionsText(db: D1Database, memoId: string): Promise<string> {
  const { results } = await db
    .prepare("SELECT description FROM attachments WHERE memo_id = ? AND description IS NOT NULL")
    .bind(memoId)
    .all<{ description: string }>();
  return results.length ? "\n" + results.map((r) => r.description).join("\n") : "";
}

export async function embed(env: Env, texts: string[]): Promise<number[][]> {
  const res = (await env.AI.run(EMBED_MODEL, { text: texts })) as { data?: number[][] };
  if (!res.data || res.data.length !== texts.length) throw new Error("embedding failed");
  return res.data;
}

interface IndexRow {
  id: string;
  user_id: string;
  content: string;
  created_at: number;
}

const IN_CHUNK = 80;

/** 给一批 memo 算向量、写 Vectorize，并同步 FTS；成功后记下 vector_hash */
export async function indexMemos(env: Env, input: IndexRow[]) {
  if (!input.length) return;
  // 隐私、已归档、回收站里的 memo 都不进搜索与向量索引，避免归档条目占满 FTS/Vectorize topK 名额导致活跃笔记漏召回
  const okIds = new Set<string>();
  for (let i = 0; i < input.length; i += IN_CHUNK) {
    const slice = input.slice(i, i + IN_CHUNK).map((r) => r.id);
    const { results: ok } = await env.DB.prepare(
      `SELECT id FROM memos WHERE is_private = 0 AND archived_at IS NULL AND deleted_at IS NULL AND id IN (${slice.map(() => "?").join(",")})`,
    )
      .bind(...slice)
      .all<{ id: string }>();
    for (const r of ok) okIds.add(r.id);
  }
  const rows = input.filter((r) => okIds.has(r.id));
  if (!rows.length) return;
  // 图片描述 / 语音转写也参与检索
  const extra = new Map<string, string>();
  for (let i = 0; i < rows.length; i += IN_CHUNK) {
    const slice = rows.slice(i, i + IN_CHUNK).map((r) => r.id);
    const { results: atts } = await env.DB.prepare(
      `SELECT memo_id, description FROM attachments
        WHERE description IS NOT NULL AND memo_id IN (${slice.map(() => "?").join(",")})`,
    )
      .bind(...slice)
      .all<{ memo_id: string; description: string }>();
    for (const a of atts) extra.set(a.memo_id, `${extra.get(a.memo_id) ?? ""}\n${a.description}`);
  }
  const texts = rows.map((r) => embedText(r.content + (extra.get(r.id) ?? "")));
  // 没有任何文字的 memo（如没有转写的语音）不算向量，但照样标记为已索引，避免补算任务反复重试
  const withText = rows.map((_, i) => i).filter((i) => texts[i].trim());
  if (withText.length) {
    const vectors = await embed(env, withText.map((i) => texts[i]));
    await env.VECTORS.upsert(
      withText.map((i, k) => ({ id: rows[i].id, values: vectors[k], metadata: { userId: rows[i].user_id, createdAt: rows[i].created_at } })),
    );
  }
  const hashes = await Promise.all(texts.map((t) => sha256(t)));
  await env.DB.batch(
    rows.flatMap((r, i) => [
      ...publicFtsStatements(env.DB, r.id, r.user_id, r.content + (extra.get(r.id) ?? "")),
      // 只有内容没被再次修改且仍为活跃非隐私时才标记为已索引
      env.DB.prepare("UPDATE memos SET vector_hash = ? WHERE id = ? AND content = ? AND is_private = 0 AND archived_at IS NULL AND deleted_at IS NULL").bind(hashes[i], r.id, r.content),
    ]),
  );
  // 算向量期间被标为隐私 / 归档 / 进回收站的：删掉刚写入的向量
  if (withText.length) {
    const ids = withText.map((i) => rows[i].id);
    const turnedIds: string[] = [];
    for (let i = 0; i < ids.length; i += IN_CHUNK) {
      const slice = ids.slice(i, i + IN_CHUNK);
      const { results: turned } = await env.DB.prepare(
        `SELECT id FROM memos WHERE (is_private = 1 OR archived_at IS NOT NULL OR deleted_at IS NOT NULL) AND id IN (${slice.map(() => "?").join(",")})`,
      )
        .bind(...slice)
        .all<{ id: string }>();
      for (const r of turned) turnedIds.push(r.id);
    }
    if (turnedIds.length) await env.VECTORS.deleteByIds(turnedIds);
  }
}

/** 新建 / 编辑后在后台算向量（隐私与归档 memo 跳过；失败也没关系，定时任务会补做） */
export function scheduleIndex(env: Env, ctx: { waitUntil(p: Promise<unknown>): void }, userId: string, memo: Memo) {
  ctx.waitUntil(
    (async () => {
      const cur = await env.DB.prepare(
        "SELECT content, is_private, archived_at FROM memos WHERE id = ? AND deleted_at IS NULL",
      )
        .bind(memo.id)
        .first<{ content: string; is_private: number; archived_at: number | null }>();
      if (!cur || cur.is_private === 1 || cur.archived_at !== null) return;
      const row = { id: memo.id, user_id: userId, content: cur.content, created_at: memo.createdAt };
      await indexMemos(env, [row]);
    })().catch((e) => console.error("index failed", memo.id, e)),
  );
}

export function scheduleRemove(env: Env, ctx: { waitUntil(p: Promise<unknown>): void }, memoId: string) {
  ctx.waitUntil(env.VECTORS.deleteByIds([memoId]).catch((e) => console.error("vector delete failed", memoId, e)));
}

/** FTS5 查询串：每个词加引号做前缀匹配，词之间是 AND */
function ftsQuery(terms: string[]) {
  return terms.map((t) => `"${t.replace(/"/g, '""')}"*`).join(" ");
}

async function keywordCandidates(
  env: Env,
  userId: string,
  q: string,
  opts: { visibility?: Visibility; filterSql?: string; filterParams?: unknown[] } = {},
): Promise<string[]> {
  const terms = queryTerms(q);
  if (!terms.length) return [];
  const ids: string[] = [];
  const visSql = opts.visibility === "token" ? ` AND ${TOKEN_VISIBLE_SQL}` : "";
  const filterSql = opts.filterSql ?? "";
  const filterParams = opts.filterParams ?? [];
  // 将活跃状态、可见性与标签/视图条件前推到 FTS5 JOIN 查询中，彻底消除窄筛选下的后置过滤漏召回
  const canPushFilter = filterParams.length <= 80;
  try {
    const { results } = await env.DB.prepare(
      `SELECT memos_fts.memo_id
         FROM memos_fts JOIN memos m ON m.id = memos_fts.memo_id
        WHERE memos_fts MATCH ? AND memos_fts.user_id = ? AND m.user_id = ? AND ${LIVE_SQL}${visSql}${canPushFilter ? filterSql : ""}
        ORDER BY bm25(memos_fts) LIMIT ?`,
    )
      .bind(ftsQuery(terms), userId, userId, ...(canPushFilter ? filterParams : []), CANDIDATES)
      .all<{ memo_id: string }>();
    ids.push(...results.map((r) => r.memo_id));
  } catch (e) {
    console.error("fts query failed", e);
  }
  // 兜底：仅当 FTS5 未凑满 CANDIDATES 时才用子串匹配补全，避免每次搜索都触发全表 LIKE 扫描消耗 D1 行读额度
  const words = q.trim().split(/\s+/).filter(Boolean).slice(0, 12);
  if (ids.length < CANDIDATES && words.length) {
    const pushLikeFilter = filterParams.length + words.length <= 85;
    const { results } = await env.DB.prepare(
      `SELECT m.id FROM memos m WHERE m.user_id = ? AND ${LIVE_SQL}${visSql}${pushLikeFilter ? filterSql : ""} AND ${words.map(() => `${MASKED_SQL} LIKE ? ESCAPE '\\'`).join(" AND ")}
        ORDER BY m.created_at DESC LIMIT ?`,
    )
      .bind(userId, ...(pushLikeFilter ? filterParams : []), ...words.map((w) => `%${escapeLike(w)}%`), CANDIDATES)
      .all<{ id: string }>();
    const seen = new Set(ids);
    for (const r of results) if (!seen.has(r.id) && ids.length < CANDIDATES) ids.push(r.id), seen.add(r.id);
  }
  return ids;
}

async function semanticCandidates(env: Env, userId: string, q: string, topK = CANDIDATES) {
  const [vector] = await embed(env, [q.slice(0, EMBED_MAX_CHARS)]);
  const res = await env.VECTORS.query(vector, { topK, filter: { userId } });
  return res.matches.filter((m) => m.score >= SEMANTIC_MIN).map((m) => ({ id: m.id, score: m.score }));
}

async function fetchMemos(
  env: Env,
  userId: string,
  ids: string[],
  opts: { tag?: string; visibility?: Visibility; excludePrivate?: boolean; filter?: FilterNode | null; tz?: number } = {},
) {
  if (!ids.length) return new Map<string, Memo>();
  let extraWhere = "";
  if (opts.visibility === "token") extraWhere += ` AND ${TOKEN_VISIBLE_SQL}`;
  else if (opts.excludePrivate) extraWhere += " AND m.is_private = 0";

  const t = opts.tag?.trim().replace(/^#/, "");
  // 祖先标签已物化，精确匹配父标签即可覆盖子标签
  const tagNode: FilterNode | null = t
    ? { kind: "condition", field: "tag", op: "eq", value: t }
    : null;
  const filter = combineFilterNodes(opts.filter, tagNode);
  let filterSql = "";
  let filterParams: unknown[] = [];
  if (!isEmptyFilterNode(filter)) {
    const compiled = compileFilter(filter, { tz: opts.tz });
    if (compiled.sql) {
      filterSql = ` AND (${compiled.sql})`;
      filterParams = compiled.params;
    }
  }
  // 动态计算每批 IN 的条数，确保 1(userId) + chunk + filterParams ≤ 90（D1 上限 100）
  if (filterParams.length > 88) {
    throw new MemoError(400, "筛选条件参数过多，请精简后再试");
  }
  const chunkSize = Math.max(1, 90 - 1 - filterParams.length);
  const allRows: MemoRow[] = [];
  for (let i = 0; i < ids.length; i += chunkSize) {
    const slice = ids.slice(i, i + chunkSize);
    const sql = `${SELECT_MEMO} WHERE m.user_id = ? AND ${LIVE_SQL}${extraWhere} AND m.id IN (${slice.map(() => "?").join(",")})${filterSql}`;
    const { results } = await env.DB.prepare(sql)
      .bind(userId, ...slice, ...filterParams)
      .all<MemoRow>();
    allRows.push(...results);
  }
  const hydrated = await hydrateMemos(env.DB, allRows);
  return new Map(hydrated.map((m) => [m.id, m]));
}

export async function search(
  env: Env,
  userId: string,
  opts: {
    q: string;
    tag?: string;
    mode?: SearchMode;
    sort?: SearchSort;
    /** 保存视图的排序（newest / oldest / updated）；不传时按 sort 开关走相关度 / 时间 */
    order?: MemoSort;
    limit?: number;
    visibility?: Visibility;
    filter?: FilterNode | null;
    tz?: number;
  },
) {
  const mode = opts.mode ?? "hybrid";
  // 预编译筛选条件，供关键词检索前推过滤与语义检索候选池自适应放大
  const t = opts.tag?.trim().replace(/^#/, "");
  const tagNode: FilterNode | null = t ? { kind: "condition", field: "tag", op: "eq", value: t } : null;
  const combinedFilter = combineFilterNodes(opts.filter, tagNode);
  let filterSql = "";
  let filterParams: unknown[] = [];
  if (!isEmptyFilterNode(combinedFilter)) {
    const compiled = compileFilter(combinedFilter, { tz: opts.tz });
    if (compiled.sql) {
      filterSql = ` AND (${compiled.sql})`;
      filterParams = compiled.params;
    }
  }
  const hasFilter = Boolean(filterSql);

  const [kw, sem] = await Promise.all([
    mode === "semantic"
      ? []
      : keywordCandidates(env, userId, opts.q, { visibility: opts.visibility, filterSql, filterParams }),
    mode === "keyword"
      ? []
      : semanticCandidates(env, userId, opts.q, hasFilter ? FILTERED_SEMANTIC_CANDIDATES : CANDIDATES).catch((e) => {
          // 语义检索失败时退化为关键词检索，不让整个搜索失败
          console.error("semantic search failed", e);
          return [] as { id: string; score: number }[];
        }),
  ]);

  const scores = new Map<string, number>();
  const match = new Map<string, Match>();
  kw.forEach((id, i) => {
    scores.set(id, (scores.get(id) ?? 0) + KEYWORD_RRF_WEIGHT / (RRF_K + i + 1));
    match.set(id, { ...match.get(id), keywordRank: i + 1 });
  });
  sem.forEach(({ id, score }, i) => {
    scores.set(id, (scores.get(id) ?? 0) + SEMANTIC_RRF_WEIGHT / (RRF_K + i + 1));
    match.set(id, { ...match.get(id), semanticScore: Math.round(score * 100) / 100 });
  });

  const memos = await fetchMemos(env, userId, [...scores.keys()], {
    tag: opts.tag,
    visibility: opts.visibility,
    filter: opts.filter ?? undefined,
    tz: opts.tz,
  });
  let list = [...memos.values()].map((m) => ({ ...m, match: match.get(m.id)!, score: scores.get(m.id)! }));
  const order = opts.order;
  if (order === "oldest") list.sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  else if (order === "updated") list.sort((a, b) => b.updatedAt - a.updatedAt || b.createdAt - a.createdAt);
  else if (order === "newest") list.sort((a, b) => b.createdAt - a.createdAt || b.id.localeCompare(a.id));
  else list.sort((a, b) => (opts.sort === "time" ? b.createdAt - a.createdAt : b.score - a.score || b.createdAt - a.createdAt));
  const safeLimit = Math.min(Math.max(Math.trunc(opts.limit ?? 50) || 50, 1), 100);
  list = list.slice(0, safeLimit);
  return {
    memos: list.map(({ score: _, ...m }) => m),
    nextCursor: null,
    stats: {
      total: list.length,
      keyword: list.filter((m) => m.match.keywordRank).length,
      semantic: list.filter((m) => m.match.semanticScore).length,
    },
  };
}

/** 相关笔记：校验归属后用 memo 自身的向量查最近邻，排除自己，防止跨租户向量探测 */
export async function related(env: Env, userId: string, memoId: string, limit = 3, visibility: Visibility = "owner") {
  const safeLimit = Math.min(Math.max(Math.trunc(limit) || 3, 1), 20);
  const extra = visibility === "token" ? ` AND ${TOKEN_VISIBLE_SQL}` : "";
  const owned = await env.DB.prepare(
    `SELECT 1 AS ok FROM memos m WHERE m.id = ? AND m.user_id = ? AND m.deleted_at IS NULL${extra}`,
  )
    .bind(memoId, userId)
    .first<{ ok: number }>();
  if (!owned) return [];
  let matches: VectorizeMatch[];
  try {
    ({ matches } = await env.VECTORS.queryById(memoId, { topK: safeLimit + 1, filter: { userId } }));
  } catch {
    return []; // 还没有向量
  }
  const hits = matches.filter((m) => m.id !== memoId && m.score >= RELATED_MIN).slice(0, safeLimit);
  const memos = await fetchMemos(env, userId, hits.map((h) => h.id), { visibility, excludePrivate: true });
  return hits
    .filter((h) => memos.has(h.id))
    .map((h) => ({ ...memos.get(h.id)!, score: Math.round(h.score * 100) / 100 }));
}

// ---------- 索引状态 / 补算任务 ----------

export async function indexStatus(env: Env, userId: string) {
  const [counts, job] = await Promise.all([
    env.DB.prepare(
      "SELECT COUNT(*) AS total, COUNT(vector_hash) AS indexed FROM memos WHERE user_id = ? AND is_private = 0 AND archived_at IS NULL AND deleted_at IS NULL",
    )
      .bind(userId)
      .first<{ total: number; indexed: number }>(),
    env.DB.prepare("SELECT instance_id, started_at FROM index_jobs WHERE user_id = ?")
      .bind(userId)
      .first<{ instance_id: string; started_at: number }>(),
  ]);
  let running = false;
  let jobStatus: string | null = null;
  if (job) {
    try {
      jobStatus = (await (await env.INDEX_WORKFLOW.get(job.instance_id)).status()).status;
      running = ["queued", "running", "waiting", "paused"].includes(jobStatus);
    } catch {
      jobStatus = "unknown";
    }
  }
  return {
    total: counts?.total ?? 0,
    indexed: counts?.indexed ?? 0,
    running,
    jobStatus,
    jobStartedAt: job?.started_at ?? null,
    model: EMBED_MODEL,
    fusion: "RRF",
  };
}

/** 启动补算；full = true 时先清空该用户的向量状态（重建索引） */
export async function startIndexJob(env: Env, userId: string, full: boolean) {
  const status = await indexStatus(env, userId);
  if (status.running) return status;
  if (full) await env.DB.prepare("UPDATE memos SET vector_hash = NULL WHERE user_id = ?").bind(userId).run();
  const instance = await env.INDEX_WORKFLOW.create({ params: { userId } });
  await env.DB.prepare(
    `INSERT INTO index_jobs (user_id, instance_id, started_at) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET instance_id = excluded.instance_id, started_at = excluded.started_at`,
  )
    .bind(userId, instance.id, Date.now())
    .run();
  return indexStatus(env, userId);
}

/** 失败冷却：若上次补算任务失败，至少间隔 30 分钟再自动重试，避免毒丸 memo 每 15 分钟空转消耗配额 */
const BACKFILL_ERROR_COOLDOWN_MS = 30 * 60_000;

/** 定时任务：给有未索引的活跃 memo 或还没算属性的用户启动补算 */
export async function backfillAll(env: Env) {
  const cutoff = Date.now() - 5 * 60_000;
  const { results } = await env.DB.prepare(
    `SELECT DISTINCT user_id FROM memos
      WHERE deleted_at IS NULL
        AND ((vector_hash IS NULL AND is_private = 0 AND archived_at IS NULL AND updated_at < ?)
          OR (props IS NULL AND updated_at < ?))`,
  )
    .bind(cutoff, cutoff)
    .all<{ user_id: string }>();
  for (const { user_id } of results) {
    try {
      const status = await indexStatus(env, user_id);
      if (status.running) continue;
      if (
        status.jobStartedAt &&
        Date.now() - status.jobStartedAt < BACKFILL_ERROR_COOLDOWN_MS &&
        (status.jobStatus === "errored" || status.jobStatus === "terminated")
      ) {
        continue;
      }
      await startIndexJob(env, user_id, false);
    } catch (e) {
      console.error("backfill start failed", user_id, e);
    }
  }
}
