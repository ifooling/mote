// memo 的读写逻辑。REST 接口（memos.ts）和 MCP（mcp.ts）共用。
import { extractTags, withAncestorTags } from "../shared/tags";
import { computeMemoProps, parseMemoProps } from "../shared/props";
import { parseSearchQuery } from "../shared/search-query";
import {
  combineFilterNodes,
  filterStateToNode,
  isEmptyFilterNode,
  type FilterNode,
} from "../shared/filter";
import { compileFilter } from "./filter-compiler";
import type { Source } from "./env";
import { attachmentDescriptionsText, ftsStatements } from "./search";
import { maskPrivate } from "./privacy";

export interface MemoRow {
  id: string;
  content: string;
  source: string;
  created_at: number;
  updated_at: number;
  tags?: string | null;
  attachments?: string | null;
  is_private?: number;
  masked_content?: string | null;
  visibility?: string | null;
  pinned_at?: number | null;
  archived_at?: number | null;
  deleted_at?: number | null;
  props?: string | null;
  share_count?: number;
  author_name?: string | null;
}

/** memo 的公开状态；与 owner/token 的 Visibility 不是一回事 */
export type MemoVisibility = "private" | "public";

/** owner：网页会话，能看到全部（隐私 memo 返回遮挡文本）；token：CLI / API / MCP，看不到隐私 memo */
export type Visibility = "owner" | "token";

// 兼容旧导入路径；实现已移到 filter-compiler，避免 compiler 反向依赖 memo-service
export { MASKED_SQL } from "./filter-compiler";

export interface Attachment {
  id: string;
  kind: "image" | "voice";
  mime: string | null;
  durationMs: number | null;
  description: string | null;
  hasFile: boolean;
  playable: boolean;
}

export type Memo = ReturnType<typeof toMemo>;

export const MAX_LEN = 20_000;

export function escapeLike(s: string): string {
  return s.replace(/[\\%_]/g, (m) => "\\" + m);
}

/** raw = true 时返回原文（只给网页会话的取原文 / 导出原文用） */
export function toMemo(
  r: MemoRow,
  opts: { raw?: boolean; tags?: string[]; attachments?: Attachment[]; shareCount?: number } = {},
) {
  const isPrivate = r.is_private === 1;
  const parsedProps = parseMemoProps(r.props);
  // 隐私 memo 的标题是从原文算出来的，遮挡时不能把它带出去
  const props = isPrivate && !opts.raw && parsedProps ? { ...parsedProps, title: null } : parsedProps;
  return {
    id: r.id,
    content: isPrivate && !opts.raw ? (r.masked_content ?? "••••") : r.content,
    private: isPrivate,
    visibility: (r.visibility === "public" ? "public" : "private") as MemoVisibility,
    shareCount: opts.shareCount ?? r.share_count ?? 0,
    pinnedAt: r.pinned_at ?? null,
    archivedAt: r.archived_at ?? null,
    deletedAt: r.deleted_at ?? null,
    props,
    source: r.source,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    tags: opts.tags ?? (r.tags ? r.tags.split("\u001f").sort() : []),
    attachments: opts.attachments ?? (r.attachments ? (JSON.parse(r.attachments) as Attachment[]) : []),
  };
}

/** Token 看不到隐私 memo */
export const TOKEN_VISIBLE_SQL = "m.is_private = 0";

/** 公开接口唯一允许的可见条件 */
export const PUBLIC_VISIBLE_SQL = "m.visibility = 'public' AND m.is_private = 0";

/** 正常状态：未归档、不在回收站。时间线 / 搜索 / 公开页 / 洞察材料默认只看这些 */
export const LIVE_SQL = "m.archived_at IS NULL AND m.deleted_at IS NULL";
/** 已归档：收在归档区，不进主时间线，也不出现在公开页和洞察材料里 */
export const ARCHIVED_SQL = "m.archived_at IS NOT NULL AND m.deleted_at IS NULL";
/** 回收站：软删除，30 天后由定时任务彻底清除 */
export const TRASHED_SQL = "m.deleted_at IS NOT NULL";

export type MemoState = "active" | "archived" | "trash";
/** 列表 / 导出：all = 正常 + 归档，不含回收站（导出时不会悄悄漏掉归档笔记） */
export type MemoQueryState = MemoState | "all";

const STATE_SQL: Record<MemoQueryState, string> = {
  active: LIVE_SQL,
  archived: ARCHIVED_SQL,
  trash: TRASHED_SQL,
  all: "m.deleted_at IS NULL",
};

export function isMemoState(value: string | undefined): value is MemoState {
  return value === "active" || value === "archived" || value === "trash";
}

export function stateClause(state: MemoQueryState = "active"): string {
  return STATE_SQL[state];
}

/** 视图 / 搜索的排序；relevance 只用于混合检索，普通列表回落到 newest */
export type MemoSort = "newest" | "oldest" | "updated" | "relevance";
export function isMemoSort(value: string | undefined | null): value is MemoSort {
  return value === "newest" || value === "oldest" || value === "updated" || value === "relevance";
}

/**
 * 构造 WHERE 子句：状态 + 搜索语法 AST + 保存视图 AST + 标签。
 * 搜索框自由文本也走 AST 的 content.contains，普通列表因此始终是确定性 SQL 过滤。
 */
export function buildFilter(
  userId: string,
  q?: string,
  tag?: string,
  opts: {
    visibility?: Visibility;
    publicOnly?: boolean;
    state?: MemoQueryState;
    /** 保存视图的筛选根节点；与搜索框语法、标签做 AND */
    viewFilter?: FilterNode | null;
    /** 创建时间区间（毫秒，含头不含尾），日历按天筛选用 */
    from?: number;
    to?: number;
    /** 用户时区偏移（Date#getTimezoneOffset），日期语法按本地日期解析 */
    tz?: number;
  } = {},
) {
  const where = ["m.user_id = ?", stateClause(opts.state)];
  const params: unknown[] = [userId];
  if (opts.visibility === "token") where.push(TOKEN_VISIBLE_SQL);
  if (opts.publicOnly) where.push("m.visibility = 'public' AND m.is_private = 0");
  if (opts.from !== undefined && opts.to !== undefined) {
    where.push("m.created_at >= ? AND m.created_at < ?");
    params.push(opts.from, opts.to);
  }

  const nodes: FilterNode[] = [filterStateToNode(parseSearchQuery(q))];
  if (opts.viewFilter) nodes.push(opts.viewFilter);
  const t = tag?.trim().replace(/^#/, "");
  if (t) {
    // 祖先标签已物化，精确匹配父标签即可覆盖全部子标签
    const tagCondition: FilterNode = { kind: "condition", field: "tag", op: "eq", value: t };
    nodes.push(tagCondition);
  }

  const filter = combineFilterNodes(...nodes);
  if (!isEmptyFilterNode(filter)) {
    const compiled = compileFilter(filter, { tz: opts.tz });
    if (compiled.sql) {
      where.push(`(${compiled.sql})`);
      params.push(...compiled.params);
    }
  }
  // 留出游标（3）+ LIMIT（1）余量，防止单条 SQL 触发 D1 100 绑定参数上限导致 500
  if (params.length > 90) {
    throw new MemoError(400, "筛选条件参数过多，请精简后再试");
  }
  return { sql: where.join(" AND "), params, filter };
}

/** 纯主表 SELECT（不含每行相关子查询）；关联标签、附件、分享数统一由 hydrateMemos 批量 IN 组装 */
export const SELECT_MEMO = `SELECT m.id, m.content, m.source, m.created_at, m.updated_at,
  m.is_private, m.masked_content, m.visibility, m.pinned_at, m.archived_at, m.deleted_at, m.props
  FROM memos m`;

/** 公开接口的纯主表 SELECT：带上作者显示名，不取内部字段；由 hydratePublicMemos 批量组装 */
export const SELECT_PUBLIC_MEMO = `SELECT m.id, m.content, m.source, m.created_at, m.updated_at,
  m.is_private, m.visibility, u.name AS author_name
  FROM memos m JOIN users u ON u.id = m.user_id`;

/** 公开接口只输出这些字段；绝不返回 is_private / masked_content 等内部状态 */
export function toPublicMemo(r: MemoRow, extras?: { tags?: string[]; attachments?: Attachment[] }) {
  return {
    id: r.id,
    content: r.content,
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    tags: extras?.tags ?? (r.tags ? r.tags.split("\u001f").sort() : []),
    attachments: extras?.attachments ?? (r.attachments ? (JSON.parse(r.attachments) as Attachment[]) : []),
    authorName: r.author_name || "匿名",
  };
}

interface AttRawRow {
  memo_id: string;
  id: string;
  kind: string;
  mime: string | null;
  duration_ms: number | null;
  description: string | null;
  r2_key: string | null;
  playback_key: string | null;
}

const HYDRATE_CHUNK = 80;

/** 批量 IN 拉取标签、附件与有效分享数并内存组装，彻底消除 SELECT_MEMO 每行 3 个相关子查询 */
async function loadMemoRelations(
  db: D1Database,
  rows: MemoRow[],
  includeShares: boolean,
): Promise<{
  tagsByMemo: Map<string, string[]>;
  attsByMemo: Map<string, Attachment[]>;
  sharesByMemo: Map<string, number>;
}> {
  const tagsByMemo = new Map<string, string[]>();
  const attsByMemo = new Map<string, Attachment[]>();
  const sharesByMemo = new Map<string, number>();
  if (!rows.length) return { tagsByMemo, attsByMemo, sharesByMemo };

  const contentById = new Map(rows.map((r) => [r.id, r.content] as const));
  const uniqueIds = [...contentById.keys()];
  const now = Date.now();

  for (let i = 0; i < uniqueIds.length; i += HYDRATE_CHUNK) {
    const chunk = uniqueIds.slice(i, i + HYDRATE_CHUNK);
    const placeholders = chunk.map(() => "?").join(",");
    const stmts: D1PreparedStatement[] = [
      db.prepare(`SELECT memo_id, tag FROM memo_tags WHERE memo_id IN (${placeholders})`).bind(...chunk),
      db
        .prepare(
          `SELECT memo_id, id, kind, mime, duration_ms, description, r2_key, playback_key
             FROM attachments WHERE memo_id IN (${placeholders})`,
        )
        .bind(...chunk),
    ];
    if (includeShares) {
      stmts.push(
        db
          .prepare(
            `SELECT memo_id, COUNT(*) AS n FROM memo_shares
              WHERE memo_id IN (${placeholders}) AND revoked_at IS NULL
                AND (expires_at IS NULL OR expires_at > ?)
              GROUP BY memo_id`,
          )
          .bind(...chunk, now),
      );
    }

    const res = await db.batch(stmts);
    const tagRows = (res[0]?.results ?? []) as { memo_id: string; tag: string }[];
    const attRows = (res[1]?.results ?? []) as AttRawRow[];
    const shareRows = includeShares ? ((res[2]?.results ?? []) as { memo_id: string; n: number }[]) : [];

    for (const tr of tagRows) {
      let arr = tagsByMemo.get(tr.memo_id);
      if (!arr) {
        arr = [];
        tagsByMemo.set(tr.memo_id, arr);
      }
      arr.push(tr.tag);
    }

    for (const ar of attRows) {
      // 跳过已经以内联 Markdown 写在正文里的图片，与原 instr(m.content, a.id) = 0 语义一致
      const content = contentById.get(ar.memo_id) ?? "";
      if (content.includes(ar.id)) continue;
      let arr = attsByMemo.get(ar.memo_id);
      if (!arr) {
        arr = [];
        attsByMemo.set(ar.memo_id, arr);
      }
      arr.push({
        id: ar.id,
        kind: ar.kind === "voice" ? "voice" : "image",
        mime: ar.mime,
        durationMs: ar.duration_ms,
        description: ar.description,
        hasFile: ar.r2_key !== null,
        playable: ar.playback_key !== null,
      });
    }

    for (const sr of shareRows) {
      sharesByMemo.set(sr.memo_id, Number(sr.n ?? 0));
    }
  }

  for (const arr of tagsByMemo.values()) arr.sort();
  return { tagsByMemo, attsByMemo, sharesByMemo };
}

export async function hydrateMemos(
  db: D1Database,
  rows: MemoRow[],
  opts: { raw?: boolean } = {},
): Promise<Memo[]> {
  if (!rows.length) return [];
  const { tagsByMemo, attsByMemo, sharesByMemo } = await loadMemoRelations(db, rows, true);
  return rows.map((r) =>
    toMemo(r, {
      raw: opts.raw,
      tags: tagsByMemo.get(r.id) ?? [],
      attachments: attsByMemo.get(r.id) ?? [],
      shareCount: sharesByMemo.get(r.id) ?? 0,
    }),
  );
}

export async function hydratePublicMemos(db: D1Database, rows: MemoRow[]) {
  if (!rows.length) return [];
  const { tagsByMemo, attsByMemo } = await loadMemoRelations(db, rows, false);
  return rows.map((r) =>
    toPublicMemo(r, {
      tags: tagsByMemo.get(r.id) ?? [],
      attachments: attsByMemo.get(r.id) ?? [],
    }),
  );
}

function tagStatements(db: D1Database, memoId: string, userId: string, content: string) {
  return [
    db.prepare("DELETE FROM memo_tags WHERE memo_id = ?").bind(memoId),
    ...withAncestorTags(extractTags(content)).map((tag) =>
      db.prepare("INSERT INTO memo_tags (memo_id, user_id, tag) VALUES (?, ?, ?)").bind(memoId, userId, tag),
    ),
  ];
}

export class MemoError extends Error {
  constructor(
    public status: 400 | 404,
    message: string,
  ) {
    super(message);
  }
}

/** allowEmpty：带附件的 memo（如微信纯图片、无转写的语音）正文可以为空 */
function checkContent(content: unknown, allowEmpty = false): string {
  const text = String(content ?? "").trim();
  if (!text && !allowEmpty) throw new MemoError(400, "内容不能为空");
  if (text.length > MAX_LEN) throw new MemoError(400, "内容过长");
  return text;
}

const SHORT_ID_RE = /^[0-9a-fA-F-]{8,35}$/;

/** 支持 CLI 输出的 8 位短 ID 前缀解析；标准 36 位 UUID 原样返回零额外查询 */
export async function resolveMemoId(
  db: D1Database,
  userId: string,
  idOrPrefix: string,
  opts: { visibility?: Visibility; state?: MemoQueryState | "any"; allowMissing?: boolean } = {},
): Promise<string | null> {
  const raw = idOrPrefix.trim();
  if (!SHORT_ID_RE.test(raw)) return raw;
  const extra = opts.visibility === "token" ? ` AND ${TOKEN_VISIBLE_SQL}` : "";
  const state = opts.state && opts.state !== "any" ? ` AND ${stateClause(opts.state)}` : "";
  const { results } = await db
    .prepare(`SELECT m.id FROM memos m WHERE m.user_id = ? AND m.id LIKE ? ESCAPE '\\'${state}${extra} LIMIT 2`)
    .bind(userId, `${escapeLike(raw)}%`)
    .all<{ id: string }>();
  if (results.length > 1) throw new MemoError(400, "短 ID 匹配到多条笔记，请提供更长的前缀");
  if (results.length === 1) return results[0].id;
  if (opts.allowMissing) return null;
  throw new MemoError(404, "不存在");
}

function parseCursor(raw: string): { at: number; id: string } {
  const sep = raw.indexOf("_");
  if (sep <= 0 || sep === raw.length - 1) throw new MemoError(400, "cursor 格式不对");
  const at = Number(raw.slice(0, sep));
  const id = raw.slice(sep + 1);
  if (!Number.isFinite(at) || !id) throw new MemoError(400, "cursor 格式不对");
  return { at, id };
}

export async function listMemos(
  db: D1Database,
  userId: string,
  opts: {
    q?: string;
    tag?: string;
    cursor?: string | null;
    limit?: number;
    visibility?: Visibility;
    publicOnly?: boolean;
    state?: MemoState;
    /** 保存视图的筛选根节点 */
    viewFilter?: FilterNode | null;
    sort?: MemoSort;
    /** 创建时间区间（毫秒），日历的当日时间线用 */
    from?: number;
    to?: number;
    tz?: number;
  },
) {
  const limit = Math.min(Math.max(Math.trunc(opts.limit || 30), 1), 100);
  const state: MemoState = opts.state ?? "active";
  // relevance 只用于混合检索；普通列表按 newest 排列
  const sort: Exclude<MemoSort, "relevance"> = opts.sort === "oldest" || opts.sort === "updated" ? opts.sort : "newest";
  const f = buildFilter(userId, opts.q, opts.tag, {
    visibility: opts.visibility,
    publicOnly: opts.publicOnly,
    state,
    viewFilter: opts.viewFilter,
    from: opts.from,
    to: opts.to,
    tz: opts.tz,
  });
  // 只有「全部笔记」这条默认时间线把置顶条目单独提到最前；标签 / 视图 / 搜索 / 归档 / 回收站 / 日历当日里置顶仍按正常顺序
  const timeline =
    state === "active" &&
    sort === "newest" &&
    isEmptyFilterNode(f.filter) &&
    !opts.tag?.trim() &&
    !opts.publicOnly &&
    opts.from === undefined;
  if (timeline) f.sql += " AND m.pinned_at IS NULL";
  // 回收站按进入回收站的时间倒序；其余按视图 / 请求的排序
  const order =
    state === "trash" ? "m.deleted_at" : sort === "updated" ? "m.updated_at" : "m.created_at";
  const dir = state === "trash" || sort !== "oldest" ? "DESC" : "ASC";
  const cursorKey = state === "trash" ? "deleted_at" : sort === "updated" ? "updated_at" : "created_at";
  if (opts.cursor) {
    // cursor = "<时间戳>_<id>"，按 (时间, id) 同向翻页
    const { at, id } = parseCursor(opts.cursor);
    const cmp = dir === "ASC" ? ">" : "<";
    f.sql += ` AND (${order} ${cmp} ? OR (${order} = ? AND m.id ${cmp} ?))`;
    f.params.push(at, at, id);
  }
  const { results } = await db
    .prepare(`${SELECT_MEMO} WHERE ${f.sql} ORDER BY ${order} ${dir}, m.id ${dir} LIMIT ?`)
    .bind(...f.params, limit + 1)
    .all<MemoRow>();
  const page = results.slice(0, limit);
  const last = page[page.length - 1];
  const lastTs = last
    ? cursorKey === "deleted_at"
      ? last.deleted_at
      : cursorKey === "updated_at"
        ? last.updated_at
        : last.created_at
    : null;
  // 置顶区只在首屏查一次，不参与 cursor 翻页（时间线里已排除置顶条目，不会重复）
  const [memos, pinned] = await Promise.all([
    hydrateMemos(db, page),
    timeline && !opts.cursor ? listPinned(db, userId, opts.visibility) : Promise.resolve([]),
  ]);
  return {
    memos,
    pinned,
    nextCursor: results.length > limit && last ? `${lastTs ?? last.created_at}_${last.id}` : null,
  };
}

/** 首屏置顶区上限：再多就不是「置顶」而是第二条时间线了 */
export const PINNED_LIMIT = 50;

/** 置顶条目：按置顶时间倒序；Token 视图中隐私 memo 不出现在这里 */
async function listPinned(db: D1Database, userId: string, visibility?: Visibility) {
  const extra = visibility === "token" ? ` AND ${TOKEN_VISIBLE_SQL}` : "";
  const { results } = await db
    .prepare(
      `${SELECT_MEMO} WHERE m.user_id = ? AND ${LIVE_SQL} AND m.pinned_at IS NOT NULL${extra} ORDER BY m.pinned_at DESC, m.id DESC LIMIT ?`,
    )
    .bind(userId, PINNED_LIMIT)
    .all<MemoRow>();
  return hydrateMemos(db, results);
}

export async function getMemo(
  db: D1Database,
  userId: string,
  id: string,
  opts: { visibility?: Visibility; raw?: boolean; state?: MemoState | "all" | "any" } = {},
) {
  const resolved = await resolveMemoId(db, userId, id, {
    visibility: opts.visibility,
    state: opts.state,
    allowMissing: true,
  });
  if (!resolved) return null;
  const extra = opts.visibility === "token" ? ` AND ${TOKEN_VISIBLE_SQL}` : "";
  const stateOpt = opts.state;
  const state = stateOpt && stateOpt !== "any" ? ` AND ${stateClause(stateOpt)}` : "";
  const row = await db
    .prepare(`${SELECT_MEMO} WHERE m.id = ? AND m.user_id = ?${state}${extra}`)
    .bind(resolved, userId)
    .first<MemoRow>();
  if (!row) return null;
  const [memo] = await hydrateMemos(db, [row], { raw: opts.raw });
  return memo ?? null;
}

/** 新建 memo 的默认可见性；没有设置行的用户按 private。 */
export async function getDefaultVisibility(db: D1Database, userId: string): Promise<MemoVisibility> {
  const row = await db
    .prepare("SELECT default_visibility FROM user_settings WHERE user_id = ?")
    .bind(userId)
    .first<{ default_visibility: string | null }>();
  return row?.default_visibility === "public" ? "public" : "private";
}

export async function setDefaultVisibility(db: D1Database, userId: string, visibility: MemoVisibility) {
  await db
    .prepare(
      `INSERT INTO user_settings (user_id, default_visibility, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(user_id) DO UPDATE SET default_visibility = excluded.default_visibility, updated_at = excluded.updated_at`,
    )
    .bind(userId, visibility, Date.now())
    .run();
}

/** allowEmpty：带附件的 memo（如微信纯图片、无转写的语音）正文可以为空；id 由调用方指定，便于先把图片写进 R2 */
export async function createMemo(
  db: D1Database,
  userId: string,
  content: unknown,
  source: Source,
  opts: { allowEmpty?: boolean; visibility?: MemoVisibility; id?: string; extraStatements?: D1PreparedStatement[] } = {},
) {
  const text = checkContent(content, opts.allowEmpty);
  const visibility = opts.visibility ?? "private";
  const id = opts.id ?? crypto.randomUUID();
  const now = Date.now();
  const props = computeMemoProps(text);
  await db.batch([
    db
      .prepare(
        "INSERT INTO memos (id, user_id, content, source, visibility, props, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(id, userId, text, source, visibility, JSON.stringify(props), now, now),
    ...tagStatements(db, id, userId, text),
    ...ftsStatements(db, id, userId, text),
    ...(opts.extraStatements ?? []),
  ]);
  return {
    id,
    content: text,
    private: false,
    visibility,
    shareCount: 0,
    pinnedAt: null,
    archivedAt: null,
    deletedAt: null,
    props,
    source,
    createdAt: now,
    updatedAt: now,
    tags: withAncestorTags(extractTags(text)).sort(),
    attachments: [],
  } as Memo;
}

export async function updateMemo(
  db: D1Database,
  userId: string,
  id: string,
  content: unknown,
  opts: { visibility?: Visibility; allowEmpty?: boolean; extraStatements?: D1PreparedStatement[] } = {},
) {
  const resolvedId = (await resolveMemoId(db, userId, id, { visibility: opts.visibility, state: "all" }))!;
  const extra = opts.visibility === "token" ? ` AND ${TOKEN_VISIBLE_SQL}` : "";
  const existing = await db
    .prepare(
      `SELECT created_at, source, is_private, visibility, pinned_at, archived_at,
              EXISTS (SELECT 1 FROM attachments WHERE memo_id = m.id) AS has_att
         FROM memos m WHERE m.id = ? AND m.user_id = ? AND m.deleted_at IS NULL${extra}`,
    )
    .bind(resolvedId, userId)
    .first<{
      created_at: number;
      source: string;
      is_private: number;
      visibility: string;
      pinned_at: number | null;
      archived_at: number | null;
      has_att: number;
    }>();
  if (!existing) throw new MemoError(404, "不存在");
  const text = checkContent(content, existing.has_att === 1 || Boolean(opts.allowEmpty));
  const now = Date.now();
  const isPrivate = existing.is_private === 1;
  const masked = isPrivate ? maskPrivate(text) : null;
  const props = computeMemoProps(text);
  // 归档笔记不进 FTS 避免占坑；正常非隐私笔记同步写 FTS 时保留已有附件描述
  const attExtra = !existing.archived_at && !isPrivate ? await attachmentDescriptionsText(db, resolvedId) : "";
  const fts = existing.archived_at
    ? [db.prepare("DELETE FROM memos_fts WHERE memo_id = ? AND user_id = ?").bind(resolvedId, userId)]
    : ftsStatements(db, resolvedId, userId, isPrivate ? masked! : text + attExtra);
  await db.batch([
    db
      .prepare("UPDATE memos SET content = ?, masked_content = ?, props = ?, updated_at = ?, vector_hash = NULL WHERE id = ? AND user_id = ?")
      .bind(text, masked, JSON.stringify(props), now, resolvedId, userId),
    ...tagStatements(db, resolvedId, userId, text),
    ...fts,
    ...(opts.extraStatements ?? []),
  ]);
  const [shareRes, attRes] = await db.batch([
    db
      .prepare(
        "SELECT COUNT(*) AS n FROM memo_shares WHERE memo_id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)",
      )
      .bind(resolvedId, now),
    db
      .prepare(
        "SELECT id, kind, mime, duration_ms, description, r2_key, playback_key FROM attachments WHERE memo_id = ?",
      )
      .bind(resolvedId),
  ]);
  const shareCount = Number(((shareRes.results[0] as { n?: number } | undefined)?.n) ?? 0);
  const attachments: Attachment[] = ((attRes.results ?? []) as Omit<AttRawRow, "memo_id">[])
    .filter((a) => !text.includes(a.id))
    .map((a) => ({
      id: a.id,
      kind: a.kind === "voice" ? "voice" : "image",
      mime: a.mime,
      durationMs: a.duration_ms,
      description: a.description,
      hasFile: a.r2_key !== null,
      playable: a.playback_key !== null,
    }));

  return {
    id: resolvedId,
    content: isPrivate ? masked! : text,
    private: isPrivate,
    visibility: (existing.visibility === "public" ? "public" : "private") as MemoVisibility,
    shareCount,
    pinnedAt: existing.pinned_at ?? null,
    archivedAt: existing.archived_at ?? null,
    deletedAt: null,
    props: isPrivate ? { ...props, title: null } : props,
    source: existing.source,
    createdAt: existing.created_at,
    updatedAt: now,
    tags: withAncestorTags(extractTags(text)).sort(),
    attachments,
  } as Memo;
}

/** 彻底删除 memo（回收站清理 / 手动「彻底删除」）；返回需要从 R2 删除的文件 key */
export async function purgeMemo(db: D1Database, userId: string, id: string, visibility?: Visibility): Promise<{ id: string; files: string[] }> {
  const resolvedId = (await resolveMemoId(db, userId, id, { visibility, state: "any" }))!;
  const extra = visibility === "token" ? ` AND ${TOKEN_VISIBLE_SQL}` : "";
  const exists = await db
    .prepare(`SELECT m.id FROM memos m WHERE m.id = ? AND m.user_id = ?${extra}`)
    .bind(resolvedId, userId)
    .first<{ id: string }>();
  if (!exists) throw new MemoError(404, "不存在");
  const { results: files } = await db
    .prepare("SELECT r2_key, playback_key FROM attachments WHERE memo_id = ? AND user_id = ?")
    .bind(resolvedId, userId)
    .all<{ r2_key: string | null; playback_key: string | null }>();
  const res = await db.batch([
    db.prepare("DELETE FROM memo_tags WHERE memo_id = ? AND user_id = ?").bind(resolvedId, userId),
    db.prepare("DELETE FROM memos_fts WHERE memo_id = ? AND user_id = ?").bind(resolvedId, userId),
    db
      .prepare("DELETE FROM share_unlocks WHERE share_id IN (SELECT id FROM memo_shares WHERE memo_id = ? AND user_id = ?)")
      .bind(resolvedId, userId),
    db.prepare("DELETE FROM memo_shares WHERE memo_id = ? AND user_id = ?").bind(resolvedId, userId),
    db.prepare("DELETE FROM attachments WHERE memo_id = ? AND user_id = ?").bind(resolvedId, userId),
    db.prepare("DELETE FROM memos WHERE id = ? AND user_id = ?").bind(resolvedId, userId),
  ]);
  if (!res[res.length - 1].meta.changes) throw new MemoError(404, "不存在");
  return {
    id: resolvedId,
    files: files.flatMap((f) => [f.r2_key, f.playback_key]).filter((k): k is string => !!k),
  };
}

/**
 * 软删除：进回收站，保留正文、附件和 R2 文件 30 天。
 * 同时立即下线：撤回分享链接、删除全文索引、清空向量状态（向量本身由调用方删）。
 * 返回 resolved id 与 deleted_at；已经在本回收站里的 memo 直接返回原时间（幂等）。
 */
export async function trashMemo(
  db: D1Database,
  userId: string,
  id: string,
  visibility?: Visibility,
): Promise<{ id: string; deletedAt: number }> {
  const resolvedId = (await resolveMemoId(db, userId, id, { visibility, state: "any" }))!;
  const extra = visibility === "token" ? ` AND ${TOKEN_VISIBLE_SQL}` : "";
  const row = await db
    .prepare(`SELECT m.deleted_at FROM memos m WHERE m.id = ? AND m.user_id = ?${extra}`)
    .bind(resolvedId, userId)
    .first<{ deleted_at: number | null }>();
  if (!row) throw new MemoError(404, "不存在");
  if (row.deleted_at) return { id: resolvedId, deletedAt: row.deleted_at };
  const now = Date.now();
  await db.batch([
    db
      .prepare("UPDATE memos SET deleted_at = ?, pinned_at = NULL, vector_hash = NULL WHERE id = ? AND user_id = ? AND deleted_at IS NULL")
      .bind(now, resolvedId, userId),
    db.prepare("DELETE FROM memos_fts WHERE memo_id = ? AND user_id = ?").bind(resolvedId, userId),
    db
      .prepare("UPDATE memo_shares SET revoked_at = ? WHERE memo_id = ? AND user_id = ? AND revoked_at IS NULL")
      .bind(now, resolvedId, userId),
    db
      .prepare("DELETE FROM share_unlocks WHERE share_id IN (SELECT id FROM memo_shares WHERE memo_id = ? AND user_id = ?)")
      .bind(resolvedId, userId),
  ]);
  return { id: resolvedId, deletedAt: now };
}

/**
 * 从回收站恢复。归档标记保持不变：从归档区删掉的 memo 会回到归档区，其余回到主时间线。
 * 回到主时间线时重建全文索引（非隐私带附件描述，隐私写遮挡文本），并清空向量状态让后台重算。
 */
export async function restoreMemo(db: D1Database, userId: string, id: string, visibility?: Visibility) {
  const resolvedId = (await resolveMemoId(db, userId, id, { visibility, state: "trash" }))!;
  const extra = visibility === "token" ? ` AND ${TOKEN_VISIBLE_SQL}` : "";
  const row = await db
    .prepare(
      `SELECT m.is_private, m.archived_at,
              CASE WHEN m.is_private = 1 THEN COALESCE(m.masked_content, '••••') ELSE m.content END AS fts_text
         FROM memos m WHERE m.id = ? AND m.user_id = ? AND m.deleted_at IS NOT NULL${extra}`,
    )
    .bind(resolvedId, userId)
    .first<{ is_private: number; archived_at: number | null; fts_text: string }>();
  if (!row) throw new MemoError(404, "回收站里没有这条 memo");
  const attExtra = !row.archived_at && row.is_private === 0 ? await attachmentDescriptionsText(db, resolvedId) : "";
  const fts = row.archived_at ? [] : ftsStatements(db, resolvedId, userId, row.fts_text + attExtra);
  await db.batch([
    db.prepare("UPDATE memos SET deleted_at = NULL, vector_hash = NULL WHERE id = ? AND user_id = ?").bind(resolvedId, userId),
    ...fts,
  ]);
  const memo = await getMemo(db, userId, resolvedId, { state: "any", visibility });
  if (!memo) throw new MemoError(404, "不存在");
  return memo;
}

/** 归档 / 取消归档；归档时从 FTS 移除（调用方同步删向量），取消归档时重建 FTS（调用方同步建向量） */
export async function setArchived(db: D1Database, userId: string, id: string, archived: boolean, visibility?: Visibility) {
  const resolvedId = (await resolveMemoId(db, userId, id, { visibility, state: "all" }))!;
  const extra = visibility === "token" ? ` AND ${TOKEN_VISIBLE_SQL}` : "";
  const row = await db
    .prepare(
      `SELECT m.is_private,
              CASE WHEN m.is_private = 1 THEN COALESCE(m.masked_content, '••••') ELSE m.content END AS fts_text
         FROM memos m WHERE m.id = ? AND m.user_id = ? AND m.deleted_at IS NULL${extra}`,
    )
    .bind(resolvedId, userId)
    .first<{ is_private: number; fts_text: string }>();
  if (!row) throw new MemoError(404, "不存在");
  if (archived) {
    await db.batch([
      db
        .prepare("UPDATE memos SET archived_at = ?, vector_hash = NULL WHERE id = ? AND user_id = ? AND deleted_at IS NULL")
        .bind(Date.now(), resolvedId, userId),
      db.prepare("DELETE FROM memos_fts WHERE memo_id = ? AND user_id = ?").bind(resolvedId, userId),
    ]);
  } else {
    const attExtra = row.is_private === 0 ? await attachmentDescriptionsText(db, resolvedId) : "";
    await db.batch([
      db
        .prepare("UPDATE memos SET archived_at = NULL, vector_hash = NULL WHERE id = ? AND user_id = ? AND deleted_at IS NULL")
        .bind(resolvedId, userId),
      ...ftsStatements(db, resolvedId, userId, row.fts_text + attExtra),
    ]);
  }
  const memo = await getMemo(db, userId, resolvedId, { state: "any", visibility });
  if (!memo) throw new MemoError(404, "不存在");
  return memo;
}

/** 侧栏用：归档区和回收站的条数 */
export async function memoStateCounts(db: D1Database, userId: string, visibility?: Visibility) {
  const extra = visibility === "token" ? " AND is_private = 0" : "";
  const row = await db
    .prepare(
      `SELECT COALESCE(SUM(CASE WHEN deleted_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS trash,
              COALESCE(SUM(CASE WHEN deleted_at IS NULL AND archived_at IS NOT NULL THEN 1 ELSE 0 END), 0) AS archived
         FROM memos WHERE user_id = ?${extra}`,
    )
    .bind(userId)
    .first<{ archived: number; trash: number }>();
  return { archived: row?.archived ?? 0, trash: row?.trash ?? 0 };
}

/** 置顶 / 取消置顶；pinned = true 时记录当前时间，多条置顶按这个时间倒序 */
export async function setPinned(db: D1Database, userId: string, id: string, pinned: boolean, visibility?: Visibility) {
  const resolvedId = (await resolveMemoId(db, userId, id, { visibility, state: "all" }))!;
  const extra = visibility === "token" ? " AND is_private = 0" : "";
  if (pinned) {
    // 防止置顶数超过 PINNED_LIMIT（50）后在主时间线被隐藏
    const check = await db
      .prepare(
        `SELECT m.pinned_at,
                (SELECT COUNT(*) FROM memos WHERE user_id = ? AND deleted_at IS NULL AND pinned_at IS NOT NULL) AS total_pinned
           FROM memos m WHERE m.id = ? AND m.user_id = ? AND m.deleted_at IS NULL${extra}`,
      )
      .bind(userId, resolvedId, userId)
      .first<{ pinned_at: number | null; total_pinned: number }>();
    if (!check) throw new MemoError(404, "不存在");
    if (check.pinned_at === null && check.total_pinned >= PINNED_LIMIT) {
      throw new MemoError(400, `最多置顶 ${PINNED_LIMIT} 条笔记，请先取消部分置顶`);
    }
  }
  const res = await db
    .prepare(`UPDATE memos SET pinned_at = ? WHERE id = ? AND user_id = ? AND deleted_at IS NULL${extra}`)
    .bind(pinned ? Date.now() : null, resolvedId, userId)
    .run();
  if (!res.meta.changes) throw new MemoError(404, "不存在");
  const memo = await getMemo(db, userId, resolvedId, { state: "any", visibility });
  if (!memo) throw new MemoError(404, "不存在");
  return memo;
}

export async function setMemoVisibility(
  db: D1Database,
  userId: string,
  id: string,
  visibility: MemoVisibility,
) {
  const row = await db
    .prepare("SELECT is_private, visibility FROM memos WHERE id = ? AND user_id = ? AND deleted_at IS NULL")
    .bind(id, userId)
    .first<{ is_private: number; visibility: string }>();
  if (!row) throw new MemoError(404, "不存在");
  if (visibility === "public" && row.is_private) {
    throw new MemoError(400, "隐私笔记不能公开，请先取消隐私");
  }
  await db.prepare("UPDATE memos SET visibility = ? WHERE id = ? AND user_id = ?")
    .bind(visibility, id, userId)
    .run();
  return getMemo(db, userId, id, { state: "any" });
}

/** 公开时间线：只返回已公开、非隐私的 memo */
export async function listPublicMemos(
  db: D1Database,
  opts: { tag?: string; cursor?: string | null; limit?: number } = {},
) {
  const limit = Math.min(Math.max(Math.trunc(opts.limit || 30), 1), 100);
  const where = [PUBLIC_VISIBLE_SQL, LIVE_SQL];
  const params: unknown[] = [];
  const tag = opts.tag?.trim().replace(/^#/, "");
  if (tag) {
    where.push(
      "EXISTS (SELECT 1 FROM memo_tags t WHERE t.memo_id = m.id AND (t.tag = ? OR t.tag LIKE ? ESCAPE '\\'))",
    );
    params.push(tag, `${escapeLike(tag)}/%`);
  }
  if (opts.cursor) {
    const { at, id } = parseCursor(opts.cursor);
    where.push("(m.created_at < ? OR (m.created_at = ? AND m.id < ?))");
    params.push(at, at, id);
  }
  const { results } = await db
    .prepare(`${SELECT_PUBLIC_MEMO} WHERE ${where.join(" AND ")} ORDER BY m.created_at DESC, m.id DESC LIMIT ?`)
    .bind(...params, limit + 1)
    .all<MemoRow>();
  const page = results.slice(0, limit);
  const last = page[page.length - 1];
  return {
    memos: await hydratePublicMemos(db, page),
    nextCursor: results.length > limit && last ? `${last.created_at}_${last.id}` : null,
  };
}

/** 公开时间线的标签云 */
export async function listPublicTags(db: D1Database, limit = 50) {
  const { results } = await db
    .prepare(
      `SELECT t.tag, COUNT(*) AS count FROM memo_tags t JOIN memos m ON m.id = t.memo_id
        WHERE ${PUBLIC_VISIBLE_SQL} AND ${LIVE_SQL} GROUP BY t.tag ORDER BY count DESC, t.tag ASC LIMIT ?`,
    )
    .bind(limit)
    .all<{ tag: string; count: number }>();
  return results;
}

export async function getPublicMemo(db: D1Database, id: string) {
  const row = await db
    .prepare(`${SELECT_PUBLIC_MEMO} WHERE m.id = ? AND ${PUBLIC_VISIBLE_SQL} AND ${LIVE_SQL}`)
    .bind(id)
    .first<MemoRow>();
  if (!row) return null;
  const [memo] = await hydratePublicMemos(db, [row]);
  return memo ?? null;
}

/**
 * 分享链接可以指向 private（未公开）memo，也可以指向已归档的 memo：
 * 归档只是收进归档区，不撤回已经发出去的链接；进回收站时链接已经立即被撤回。
 * 仍然要求非隐私、不在回收站。
 */
export async function getShareMemo(db: D1Database, memoId: string) {
  const row = await db
    .prepare(`${SELECT_PUBLIC_MEMO} WHERE m.id = ? AND m.is_private = 0 AND m.deleted_at IS NULL`)
    .bind(memoId)
    .first<MemoRow>();
  if (!row) return null;
  const [memo] = await hydratePublicMemos(db, [row]);
  return memo ?? null;
}

export async function listTags(db: D1Database, userId: string, visibility?: Visibility) {
  const extra = visibility === "token" ? ` AND ${TOKEN_VISIBLE_SQL}` : "";
  const { results } = await db
    .prepare(
      `SELECT t.tag, COUNT(*) AS count FROM memo_tags t JOIN memos m ON m.id = t.memo_id
        WHERE t.user_id = ? AND ${LIVE_SQL}${extra} GROUP BY t.tag ORDER BY t.tag`,
    )
    .bind(userId)
    .all<{ tag: string; count: number }>();
  return results;
}
