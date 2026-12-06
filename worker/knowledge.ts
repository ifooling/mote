// 知识库闭环接口：数据导入、批量操作、一键清空回收站、标签重命名/合并/删除、回顾（那年今日 & 随机漫步）。
import { Hono, type Context } from "hono";
import type { AppEnv } from "./env";
import { requireScope, requireUser } from "./auth";
import {
  hydrateMemos,
  LIVE_SQL,
  MAX_LEN,
  MemoError,
  SELECT_MEMO,
  TOKEN_VISIBLE_SQL,
  type Memo,
  type MemoRow,
  type Visibility,
} from "./memo-service";
import { maskPrivate } from "./privacy";
import {
  ftsStatements,
  startIndexJob,
} from "./search";
import { computeMemoProps } from "../shared/props";
import {
  appendTagToContent,
  extractTags,
  normalizeTag,
  rewriteTagsInContent,
  withAncestorTags,
} from "../shared/tags";

const MAX_IMPORT_BATCH = 500;
const MAX_BATCH_IDS = 100;
const EMPTY_TRASH_LIMIT = 200;
const R2_DELETE_BATCH = 1000;
const SQL_IN_CHUNK = 80;
const BATCH_STMT_CHUNK = 60;

/** 批量 IN 拉取多个 memo 的附件描述，避免循环内逐条查询 N+1 */
async function loadAttachmentDescriptions(db: D1Database, memoIds: string[]): Promise<Map<string, string>> {
  const map = new Map<string, string>();
  if (!memoIds.length) return map;
  for (let i = 0; i < memoIds.length; i += SQL_IN_CHUNK) {
    const slice = memoIds.slice(i, i + SQL_IN_CHUNK);
    const { results } = await db
      .prepare(
        `SELECT memo_id, description FROM attachments
          WHERE description IS NOT NULL AND memo_id IN (${slice.map(() => "?").join(",")})`,
      )
      .bind(...slice)
      .all<{ memo_id: string; description: string }>();
    for (const r of results) {
      map.set(r.memo_id, `${map.get(r.memo_id) ?? ""}\n${r.description}`);
    }
  }
  return map;
}

/** 将一批写语句按块提交，减少 D1 往返次数同时避免单次 batch 过大 */
async function flushStatements(db: D1Database, stmts: D1PreparedStatement[]) {
  for (let i = 0; i < stmts.length; i += BATCH_STMT_CHUNK) {
    await db.batch(stmts.slice(i, i + BATCH_STMT_CHUNK));
  }
}

/** 按块彻底删除一批 memo（含标签、FTS、分享、附件行），返回需清理的 R2 key */
async function bulkPurgeMemos(
  db: D1Database,
  userId: string,
  ids: string[],
  extraSql: string,
): Promise<{ purgedIds: string[]; files: string[] }> {
  const purgedIds: string[] = [];
  const files: string[] = [];
  for (let i = 0; i < ids.length; i += SQL_IN_CHUNK) {
    const slice = ids.slice(i, i + SQL_IN_CHUNK);
    const ph = slice.map(() => "?").join(",");
    const { results: valid } = await db
      .prepare(`SELECT m.id FROM memos m WHERE m.user_id = ?${extraSql} AND m.id IN (${ph})`)
      .bind(userId, ...slice)
      .all<{ id: string }>();
    if (!valid.length) continue;
    const validIds = valid.map((r) => r.id);
    const vph = validIds.map(() => "?").join(",");
    const { results: attRows } = await db
      .prepare(`SELECT r2_key, playback_key FROM attachments WHERE user_id = ? AND memo_id IN (${vph})`)
      .bind(userId, ...validIds)
      .all<{ r2_key: string | null; playback_key: string | null }>();
    for (const f of attRows) {
      if (f.r2_key) files.push(f.r2_key);
      if (f.playback_key) files.push(f.playback_key);
    }
    await db.batch([
      db.prepare(`DELETE FROM memo_tags WHERE user_id = ? AND memo_id IN (${vph})`).bind(userId, ...validIds),
      db.prepare(`DELETE FROM memos_fts WHERE user_id = ? AND memo_id IN (${vph})`).bind(userId, ...validIds),
      db
        .prepare(
          `DELETE FROM share_unlocks WHERE share_id IN (SELECT id FROM memo_shares WHERE user_id = ? AND memo_id IN (${vph}))`,
        )
        .bind(userId, ...validIds),
      db.prepare(`DELETE FROM memo_shares WHERE user_id = ? AND memo_id IN (${vph})`).bind(userId, ...validIds),
      db.prepare(`DELETE FROM attachments WHERE user_id = ? AND memo_id IN (${vph})`).bind(userId, ...validIds),
      db.prepare(`DELETE FROM memos WHERE user_id = ? AND id IN (${vph})`).bind(userId, ...validIds),
    ]);
    purgedIds.push(...validIds);
  }
  return { purgedIds, files };
}

const visibilityOf = (c: Context<AppEnv>): Visibility => (c.get("auth").kind === "session" ? "owner" : "token");

function parseTz(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isFinite(n) && Math.abs(n) <= 840 ? Math.trunc(n) : 0;
}

function tagStatements(db: D1Database, memoId: string, userId: string, content: string) {
  return [
    db.prepare("DELETE FROM memo_tags WHERE memo_id = ?").bind(memoId),
    ...withAncestorTags(extractTags(content)).map((tag) =>
      db.prepare("INSERT INTO memo_tags (memo_id, user_id, tag) VALUES (?, ?, ?)").bind(memoId, userId, tag),
    ),
  ];
}

function parseTimestamp(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    // 兼容秒级时间戳
    return value < 1e11 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value.trim()) {
    const t = Date.parse(value.trim());
    if (Number.isFinite(t) && t > 0) return t;
  }
  return null;
}

export const knowledge = new Hono<AppEnv>();

knowledge.onError((err, c) => {
  if (err instanceof MemoError) return c.json({ error: err.message }, err.status);
  throw err;
});

// ==================== 1. 数据导入 ====================

interface ImportItemInput {
  content?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  pinnedAt?: unknown;
  archivedAt?: unknown;
  tags?: unknown;
}

/** 批量导入笔记（mote JSON / Markdown / flomo HTML 前端解析后分批提交） */
knowledge.post("/memos/import", requireUser, async (c) => {
  const body = await c.req
    .json<{ items?: unknown; extraTag?: unknown; dedupe?: unknown }>()
    .catch(() => null);
  if (!body || !Array.isArray(body.items)) return c.json({ error: "items 必须是数组" }, 400);
  if (body.items.length === 0) return c.json({ imported: 0, skipped: 0, invalid: 0 });
  if (body.items.length > MAX_IMPORT_BATCH) {
    return c.json({ error: `单次最多导入 ${MAX_IMPORT_BATCH} 条，请分批提交` }, 400);
  }

  const extraTag =
    typeof body.extraTag === "string" && body.extraTag.trim()
      ? normalizeTag(body.extraTag.trim().replace(/^#/, ""))
      : null;
  const dedupe = body.dedupe !== false;
  const userId = c.get("user").id;
  const now = Date.now();

  interface Prepared {
    id: string;
    content: string;
    createdAt: number;
    updatedAt: number;
    pinnedAt: number | null;
    archivedAt: number | null;
  }

  const valid: Prepared[] = [];
  let invalid = 0;

  for (let i = 0; i < body.items.length; i++) {
    const raw = body.items[i] as ImportItemInput | null;
    if (!raw || typeof raw !== "object" || typeof raw.content !== "string") {
      invalid += 1;
      continue;
    }
    let content = raw.content.replace(/\r\n?/g, "\n").trim();
    if (!content) {
      invalid += 1;
      continue;
    }
    // 若源数据单独携带 tags 字段但正文未包含，自动补到文末
    if (Array.isArray(raw.tags)) {
      for (const t of raw.tags) {
        if (typeof t === "string" && t.trim()) content = appendTagToContent(content, t);
      }
    }
    if (extraTag) content = appendTagToContent(content, extraTag);
    if (content.length > MAX_LEN) content = content.slice(0, MAX_LEN);

    const createdAt = parseTimestamp(raw.createdAt) ?? now - (body.items.length - i);
    const updatedAt = parseTimestamp(raw.updatedAt) ?? createdAt;
    const pinnedAt = raw.pinnedAt ? (parseTimestamp(raw.pinnedAt) ?? createdAt) : null;
    const archivedAt = raw.archivedAt ? (parseTimestamp(raw.archivedAt) ?? updatedAt) : null;
    valid.push({ id: crypto.randomUUID(), content, createdAt, updatedAt, pinnedAt, archivedAt });
  }

  let skipped = 0;
  let toInsert = valid;

  if (dedupe && valid.length) {
    // 分块查重（每块 50 条 content，避免超出 D1 参数上限）：同正文即视为已导入
    const existingSet = new Set<string>();
    const uniqueContents = [...new Set(valid.map((v) => v.content))];
    for (let i = 0; i < uniqueContents.length; i += 50) {
      const chunk = uniqueContents.slice(i, i + 50);
      const { results } = await c.env.DB.prepare(
        `SELECT content FROM memos WHERE user_id = ? AND deleted_at IS NULL AND content IN (${chunk.map(() => "?").join(",")})`,
      )
        .bind(userId, ...chunk)
        .all<{ content: string }>();
      for (const r of results) existingSet.add(r.content);
    }
    const batchSeen = new Set<string>();
    toInsert = [];
    for (const item of valid) {
      if (existingSet.has(item.content) || batchSeen.has(item.content)) {
        skipped += 1;
        continue;
      }
      batchSeen.add(item.content);
      toInsert.push(item);
    }
  }

  let hasLive = false;
  // 每批 10 条落库，控制单次 batch 语句数，保证事务轻量稳定
  for (let i = 0; i < toInsert.length; i += 10) {
    const slice = toInsert.slice(i, i + 10);
    const stmts: D1PreparedStatement[] = [];
    for (const item of slice) {
      const props = computeMemoProps(item.content);
      stmts.push(
        c.env.DB.prepare(
          `INSERT INTO memos (id, user_id, content, source, visibility, props, pinned_at, archived_at, created_at, updated_at)
           VALUES (?, ?, ?, 'web', 'private', ?, ?, ?, ?, ?)`,
        ).bind(
          item.id,
          userId,
          item.content,
          JSON.stringify(props),
          item.pinnedAt,
          item.archivedAt,
          item.createdAt,
          item.updatedAt,
        ),
      );
      stmts.push(...tagStatements(c.env.DB, item.id, userId, item.content));
      if (!item.archivedAt) {
        hasLive = true;
        stmts.push(...ftsStatements(c.env.DB, item.id, userId, item.content));
      }
    }
    await c.env.DB.batch(stmts);
  }

  if (hasLive) {
    c.executionCtx.waitUntil(
      startIndexJob(c.env, userId, false).catch((e) => console.error("import reindex failed", userId, e)),
    );
  }

  return c.json({ imported: toInsert.length, skipped, invalid }, 201);
});

// ==================== 2. 批量操作 & 一键清空回收站 ====================

type BatchAction = "archive" | "unarchive" | "trash" | "restore" | "purge" | "addTag" | "removeTag";
const BATCH_ACTIONS = new Set<BatchAction>([
  "archive",
  "unarchive",
  "trash",
  "restore",
  "purge",
  "addTag",
  "removeTag",
]);

knowledge.post("/memos/batch", requireScope("memos:write"), async (c) => {
  const body = await c.req
    .json<{ ids?: unknown; action?: unknown; tag?: unknown }>()
    .catch(() => null);
  if (!body || !Array.isArray(body.ids) || typeof body.action !== "string" || !BATCH_ACTIONS.has(body.action as BatchAction)) {
    return c.json({ error: "参数不正确" }, 400);
  }
  const ids = [...new Set(body.ids.filter((x): x is string => typeof x === "string" && x.trim().length > 0))].slice(
    0,
    MAX_BATCH_IDS,
  );
  if (!ids.length) return c.json({ affected: 0, skipped: 0 });

  const action = body.action as BatchAction;
  const tag =
    typeof body.tag === "string" ? normalizeTag(body.tag.trim().replace(/^#/, "")) : null;
  if ((action === "addTag" || action === "removeTag") && !tag) {
    return c.json({ error: "请提供有效的标签名" }, 400);
  }

  const userId = c.get("user").id;
  const visibility = visibilityOf(c);
  let affected = 0;
  let skipped = 0;
  const r2Files: string[] = [];
  const removeVectors: string[] = [];
  let needReindexJob = false;

  const extra = visibility === "token" ? ` AND ${TOKEN_VISIBLE_SQL}` : "";
  const now = Date.now();

  if (action === "addTag" || action === "removeTag") {
    // D1 单条 SQL 绑定参数上限 100；分块查询避免 ids=100 时 (userId + 100 ids = 101) 越界 500
    type BatchTagRow = {
      id: string;
      content: string;
      is_private: number;
      archived_at: number | null;
      has_att: number;
    };
    const results: BatchTagRow[] = [];
    for (let i = 0; i < ids.length; i += SQL_IN_CHUNK) {
      const slice = ids.slice(i, i + SQL_IN_CHUNK);
      const res = await c.env.DB.prepare(
        `SELECT m.id, m.content, m.is_private, m.archived_at,
                EXISTS (SELECT 1 FROM attachments WHERE memo_id = m.id) AS has_att
           FROM memos m
          WHERE m.user_id = ? AND m.deleted_at IS NULL${extra}
            AND m.id IN (${slice.map(() => "?").join(",")})`,
      )
        .bind(userId, ...slice)
        .all<BatchTagRow>();
      results.push(...res.results);
    }

    const attMap = await loadAttachmentDescriptions(
      c.env.DB,
      results.filter((r) => !r.archived_at && r.is_private === 0).map((r) => r.id),
    );
    const stmts: D1PreparedStatement[] = [];
    for (const row of results) {
      const nextContent =
        action === "addTag" ? appendTagToContent(row.content, tag!) : rewriteTagsInContent(row.content, tag!, null);
      if (nextContent === row.content) {
        skipped += 1;
        continue;
      }
      if ((!nextContent.trim() && row.has_att !== 1) || nextContent.length > MAX_LEN) {
        skipped += 1;
        continue;
      }
      const isPrivate = row.is_private === 1;
      const masked = isPrivate ? maskPrivate(nextContent) : null;
      const props = computeMemoProps(nextContent);
      const attExtra = !row.archived_at && !isPrivate ? (attMap.get(row.id) ?? "") : "";
      const fts = row.archived_at
        ? [c.env.DB.prepare("DELETE FROM memos_fts WHERE memo_id = ? AND user_id = ?").bind(row.id, userId)]
        : ftsStatements(c.env.DB, row.id, userId, isPrivate ? masked! : nextContent + attExtra);
      stmts.push(
        c.env.DB.prepare(
          "UPDATE memos SET content = ?, masked_content = ?, props = ?, updated_at = ?, vector_hash = NULL WHERE id = ? AND user_id = ?",
        ).bind(nextContent, masked, JSON.stringify(props), now, row.id, userId),
        ...tagStatements(c.env.DB, row.id, userId, nextContent),
        ...fts,
      );
      affected += 1;
      if (!row.archived_at && !isPrivate) needReindexJob = true;
    }
    await flushStatements(c.env.DB, stmts);
    skipped += ids.length - results.length;
  } else if (action === "archive") {
    for (let i = 0; i < ids.length; i += SQL_IN_CHUNK) {
      const slice = ids.slice(i, i + SQL_IN_CHUNK);
      const ph = slice.map(() => "?").join(",");
      const { results: rows } = await c.env.DB.prepare(
        `SELECT m.id FROM memos m WHERE m.user_id = ? AND m.deleted_at IS NULL${extra} AND m.id IN (${ph})`,
      )
        .bind(userId, ...slice)
        .all<{ id: string }>();
      if (!rows.length) continue;
      const validIds = rows.map((r) => r.id);
      const vph = validIds.map(() => "?").join(",");
      await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE memos SET archived_at = ?, vector_hash = NULL WHERE user_id = ? AND deleted_at IS NULL AND id IN (${vph})`,
        ).bind(now, userId, ...validIds),
        c.env.DB.prepare(`DELETE FROM memos_fts WHERE user_id = ? AND memo_id IN (${vph})`).bind(userId, ...validIds),
      ]);
      removeVectors.push(...validIds);
      affected += validIds.length;
    }
    skipped = ids.length - affected;
  } else if (action === "unarchive") {
    type UnarchiveRow = { id: string; is_private: number; fts_text: string };
    const rows: UnarchiveRow[] = [];
    for (let i = 0; i < ids.length; i += SQL_IN_CHUNK) {
      const slice = ids.slice(i, i + SQL_IN_CHUNK);
      const ph = slice.map(() => "?").join(",");
      const res = await c.env.DB.prepare(
        `SELECT m.id, m.is_private,
                CASE WHEN m.is_private = 1 THEN COALESCE(m.masked_content, '••••') ELSE m.content END AS fts_text
           FROM memos m WHERE m.user_id = ? AND m.deleted_at IS NULL${extra} AND m.id IN (${ph})`,
      )
        .bind(userId, ...slice)
        .all<UnarchiveRow>();
      rows.push(...res.results);
    }
    const attMap = await loadAttachmentDescriptions(
      c.env.DB,
      rows.filter((r) => r.is_private === 0).map((r) => r.id),
    );
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < rows.length; i += SQL_IN_CHUNK) {
      const sliceIds = rows.slice(i, i + SQL_IN_CHUNK).map((r) => r.id);
      stmts.push(
        c.env.DB.prepare(
          `UPDATE memos SET archived_at = NULL, vector_hash = NULL WHERE user_id = ? AND deleted_at IS NULL AND id IN (${sliceIds.map(() => "?").join(",")})`,
        ).bind(userId, ...sliceIds),
      );
    }
    for (const r of rows) {
      const attExtra = r.is_private === 0 ? (attMap.get(r.id) ?? "") : "";
      stmts.push(...ftsStatements(c.env.DB, r.id, userId, r.fts_text + attExtra));
      if (r.is_private === 0) needReindexJob = true;
    }
    await flushStatements(c.env.DB, stmts);
    affected = rows.length;
    skipped = ids.length - affected;
  } else if (action === "trash") {
    for (let i = 0; i < ids.length; i += SQL_IN_CHUNK) {
      const slice = ids.slice(i, i + SQL_IN_CHUNK);
      const ph = slice.map(() => "?").join(",");
      const { results: rows } = await c.env.DB.prepare(
        `SELECT m.id FROM memos m WHERE m.user_id = ? AND m.deleted_at IS NULL${extra} AND m.id IN (${ph})`,
      )
        .bind(userId, ...slice)
        .all<{ id: string }>();
      if (!rows.length) continue;
      const validIds = rows.map((r) => r.id);
      const vph = validIds.map(() => "?").join(",");
      await c.env.DB.batch([
        c.env.DB.prepare(
          `UPDATE memos SET deleted_at = ?, pinned_at = NULL, vector_hash = NULL WHERE user_id = ? AND deleted_at IS NULL AND id IN (${vph})`,
        ).bind(now, userId, ...validIds),
        c.env.DB.prepare(`DELETE FROM memos_fts WHERE user_id = ? AND memo_id IN (${vph})`).bind(userId, ...validIds),
        c.env.DB.prepare(
          `UPDATE memo_shares SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL AND memo_id IN (${vph})`,
        ).bind(now, userId, ...validIds),
        c.env.DB.prepare(
          `DELETE FROM share_unlocks WHERE share_id IN (SELECT id FROM memo_shares WHERE user_id = ? AND memo_id IN (${vph}))`,
        ).bind(userId, ...validIds),
      ]);
      removeVectors.push(...validIds);
      affected += validIds.length;
    }
    skipped = ids.length - affected;
  } else if (action === "restore") {
    type RestoreRow = { id: string; is_private: number; archived_at: number | null; fts_text: string };
    const rows: RestoreRow[] = [];
    for (let i = 0; i < ids.length; i += SQL_IN_CHUNK) {
      const slice = ids.slice(i, i + SQL_IN_CHUNK);
      const ph = slice.map(() => "?").join(",");
      const res = await c.env.DB.prepare(
        `SELECT m.id, m.is_private, m.archived_at,
                CASE WHEN m.is_private = 1 THEN COALESCE(m.masked_content, '••••') ELSE m.content END AS fts_text
           FROM memos m WHERE m.user_id = ? AND m.deleted_at IS NOT NULL${extra} AND m.id IN (${ph})`,
      )
        .bind(userId, ...slice)
        .all<RestoreRow>();
      rows.push(...res.results);
    }
    const attMap = await loadAttachmentDescriptions(
      c.env.DB,
      rows.filter((r) => !r.archived_at && r.is_private === 0).map((r) => r.id),
    );
    const stmts: D1PreparedStatement[] = [];
    for (let i = 0; i < rows.length; i += SQL_IN_CHUNK) {
      const sliceIds = rows.slice(i, i + SQL_IN_CHUNK).map((r) => r.id);
      stmts.push(
        c.env.DB.prepare(
          `UPDATE memos SET deleted_at = NULL, vector_hash = NULL WHERE user_id = ? AND deleted_at IS NOT NULL AND id IN (${sliceIds.map(() => "?").join(",")})`,
        ).bind(userId, ...sliceIds),
      );
    }
    for (const r of rows) {
      if (!r.archived_at) {
        const attExtra = r.is_private === 0 ? (attMap.get(r.id) ?? "") : "";
        stmts.push(...ftsStatements(c.env.DB, r.id, userId, r.fts_text + attExtra));
        if (r.is_private === 0) needReindexJob = true;
      }
    }
    await flushStatements(c.env.DB, stmts);
    affected = rows.length;
    skipped = ids.length - affected;
  } else if (action === "purge") {
    const { purgedIds, files } = await bulkPurgeMemos(c.env.DB, userId, ids, extra);
    removeVectors.push(...purgedIds);
    r2Files.push(...files);
    affected = purgedIds.length;
    skipped = ids.length - affected;
  }

  if (removeVectors.length) {
    c.executionCtx.waitUntil(
      c.env.VECTORS.deleteByIds(removeVectors).catch((e) => console.error("batch vector delete failed", e)),
    );
  }
  if (r2Files.length && c.env.MEDIA) {
    const media = c.env.MEDIA;
    c.executionCtx.waitUntil(
      (async () => {
        for (let i = 0; i < r2Files.length; i += R2_DELETE_BATCH) {
          await media.delete(r2Files.slice(i, i + R2_DELETE_BATCH)).catch((e) =>
            console.error("batch r2 delete failed", e),
          );
        }
      })(),
    );
  }
  if (needReindexJob) {
    c.executionCtx.waitUntil(
      startIndexJob(c.env, userId, false).catch((e) => console.error("batch reindex failed", userId, e)),
    );
  }

  return c.json({ affected, skipped });
});

/** 一键清空回收站 */
knowledge.delete("/memos/trash", requireScope("memos:write"), async (c) => {
  const userId = c.get("user").id;
  const visibility = visibilityOf(c);
  const extra = visibility === "token" ? ` AND ${TOKEN_VISIBLE_SQL}` : "";
  const { results } = await c.env.DB.prepare(
    `SELECT m.id FROM memos m WHERE m.user_id = ? AND m.deleted_at IS NOT NULL${extra} LIMIT ?`,
  )
    .bind(userId, EMPTY_TRASH_LIMIT)
    .all<{ id: string }>();

  const { purgedIds, files } = await bulkPurgeMemos(
    c.env.DB,
    userId,
    results.map((r) => r.id),
    ` AND m.deleted_at IS NOT NULL${extra}`,
  );

  if (files.length && c.env.MEDIA) {
    const media = c.env.MEDIA;
    c.executionCtx.waitUntil(
      (async () => {
        for (let i = 0; i < files.length; i += R2_DELETE_BATCH) {
          await media.delete(files.slice(i, i + R2_DELETE_BATCH)).catch((e) =>
            console.error("empty trash r2 delete failed", e),
          );
        }
      })(),
    );
  }
  if (purgedIds.length) {
    c.executionCtx.waitUntil(
      c.env.VECTORS.deleteByIds(purgedIds).catch((e) => console.error("empty trash vector delete failed", e)),
    );
  }

  const rest = await c.env.DB.prepare(
    `SELECT COUNT(*) AS n FROM memos m WHERE m.user_id = ? AND m.deleted_at IS NOT NULL${extra}`,
  )
    .bind(userId)
    .first<{ n: number }>();

  return c.json({ purged: purgedIds.length, remaining: rest?.n ?? 0 });
});

// ==================== 3. 标签管理（重命名 / 合并 / 删除） ====================

/** 重命名或合并标签（同时级联修改其子标签，如 #旧/a -> #新/a） */
knowledge.post("/tags/rename", requireUser, async (c) => {
  const body = await c.req.json<{ from?: unknown; to?: unknown }>().catch(() => null);
  if (!body || typeof body.from !== "string" || typeof body.to !== "string") {
    return c.json({ error: "请提供原标签与新标签名称" }, 400);
  }
  const from = normalizeTag(body.from.trim().replace(/^#/, ""));
  const to = normalizeTag(body.to.trim().replace(/^#/, ""));
  if (!from || !to) return c.json({ error: "标签名格式不正确" }, 400);
  if (/[\s#]/.test(to)) return c.json({ error: "标签名不能包含空格或 #" }, 400);
  if (from === to) return c.json({ error: "新标签名与原标签相同" }, 400);
  if (to.startsWith(from + "/")) return c.json({ error: "不能把标签移动到自身的子标签下" }, 400);

  const userId = c.get("user").id;
  const targetExists = await c.env.DB.prepare(
    `SELECT 1 AS ok FROM memo_tags t JOIN memos m ON m.id = t.memo_id
      WHERE t.user_id = ? AND t.tag = ? AND m.deleted_at IS NULL LIMIT 1`,
  )
    .bind(userId, to)
    .first<{ ok: number }>();

  // 祖先标签已物化，按精确等值查 t.tag = from 即可找到包含该标签及所有子标签的 memo
  const { results } = await c.env.DB.prepare(
    `SELECT DISTINCT m.id, m.content, m.is_private, m.archived_at
       FROM memo_tags t JOIN memos m ON m.id = t.memo_id
      WHERE t.user_id = ? AND t.tag = ? AND m.deleted_at IS NULL`,
  )
    .bind(userId, from)
    .all<{ id: string; content: string; is_private: number; archived_at: number | null }>();

  const attMap = await loadAttachmentDescriptions(
    c.env.DB,
    results.filter((r) => !r.archived_at && r.is_private === 0).map((r) => r.id),
  );
  const now = Date.now();
  let updated = 0;
  let needReindex = false;
  const stmts: D1PreparedStatement[] = [];

  for (const row of results) {
    const nextContent = rewriteTagsInContent(row.content, from, to);
    if (nextContent === row.content || nextContent.length > MAX_LEN) continue;
    const isPrivate = row.is_private === 1;
    const masked = isPrivate ? maskPrivate(nextContent) : null;
    const props = computeMemoProps(nextContent);
    const attExtra = !row.archived_at && !isPrivate ? (attMap.get(row.id) ?? "") : "";
    const fts = row.archived_at
      ? [c.env.DB.prepare("DELETE FROM memos_fts WHERE memo_id = ? AND user_id = ?").bind(row.id, userId)]
      : ftsStatements(c.env.DB, row.id, userId, isPrivate ? masked! : nextContent + attExtra);
    stmts.push(
      c.env.DB.prepare(
        "UPDATE memos SET content = ?, masked_content = ?, props = ?, updated_at = ?, vector_hash = NULL WHERE id = ? AND user_id = ?",
      ).bind(nextContent, masked, JSON.stringify(props), now, row.id, userId),
      ...tagStatements(c.env.DB, row.id, userId, nextContent),
      ...fts,
    );
    updated += 1;
    if (!row.archived_at && !isPrivate) needReindex = true;
  }
  await flushStatements(c.env.DB, stmts);

  if (needReindex) {
    c.executionCtx.waitUntil(
      startIndexJob(c.env, userId, false).catch((e) => console.error("tag rename reindex failed", userId, e)),
    );
  }

  return c.json({ updated, merged: Boolean(targetExists), from, to });
});

/** 从所有包含该标签（及其子标签）的笔记正文中移除该标签；移除后变为空正文且无附件的笔记会自动跳过 */
knowledge.post("/tags/delete", requireUser, async (c) => {
  const body = await c.req.json<{ tag?: unknown }>().catch(() => null);
  if (!body || typeof body.tag !== "string") return c.json({ error: "请提供要删除的标签" }, 400);
  const tag = normalizeTag(body.tag.trim().replace(/^#/, ""));
  if (!tag) return c.json({ error: "标签名格式不正确" }, 400);

  const userId = c.get("user").id;
  const { results } = await c.env.DB.prepare(
    `SELECT DISTINCT m.id, m.content, m.is_private, m.archived_at,
            EXISTS (SELECT 1 FROM attachments WHERE memo_id = m.id) AS has_att
       FROM memo_tags t JOIN memos m ON m.id = t.memo_id
      WHERE t.user_id = ? AND t.tag = ? AND m.deleted_at IS NULL`,
  )
    .bind(userId, tag)
    .all<{ id: string; content: string; is_private: number; archived_at: number | null; has_att: number }>();

  const attMap = await loadAttachmentDescriptions(
    c.env.DB,
    results.filter((r) => !r.archived_at && r.is_private === 0).map((r) => r.id),
  );
  const now = Date.now();
  let updated = 0;
  let skipped = 0;
  let needReindex = false;
  const stmts: D1PreparedStatement[] = [];

  for (const row of results) {
    const nextContent = rewriteTagsInContent(row.content, tag, null);
    if (nextContent === row.content) continue;
    if (!nextContent.trim() && row.has_att !== 1) {
      skipped += 1;
      continue;
    }
    const isPrivate = row.is_private === 1;
    const masked = isPrivate ? maskPrivate(nextContent) : null;
    const props = computeMemoProps(nextContent);
    const attExtra = !row.archived_at && !isPrivate ? (attMap.get(row.id) ?? "") : "";
    const fts = row.archived_at
      ? [c.env.DB.prepare("DELETE FROM memos_fts WHERE memo_id = ? AND user_id = ?").bind(row.id, userId)]
      : ftsStatements(c.env.DB, row.id, userId, isPrivate ? masked! : nextContent + attExtra);
    stmts.push(
      c.env.DB.prepare(
        "UPDATE memos SET content = ?, masked_content = ?, props = ?, updated_at = ?, vector_hash = NULL WHERE id = ? AND user_id = ?",
      ).bind(nextContent, masked, JSON.stringify(props), now, row.id, userId),
      ...tagStatements(c.env.DB, row.id, userId, nextContent),
      ...fts,
    );
    updated += 1;
    if (!row.archived_at && !isPrivate) needReindex = true;
  }
  await flushStatements(c.env.DB, stmts);

  if (needReindex) {
    c.executionCtx.waitUntil(
      startIndexJob(c.env, userId, false).catch((e) => console.error("tag delete reindex failed", userId, e)),
    );
  }

  return c.json({ updated, skipped, tag });
});

// ==================== 4. 回顾：那年今日 & 随机漫步 ====================

/** 那年今日：按往年当日时间戳范围走 created_at 索引查询，避免 strftime() 全表扫描 */
knowledge.get("/review/on-this-day", requireScope("memos:read"), async (c) => {
  const userId = c.get("user").id;
  const visibility = visibilityOf(c);
  const offsetSec = -parseTz(c.req.query("tz")) * 60;
  const nowLocal = new Date(Date.now() + offsetSec * 1000);
  const thisYear = nowLocal.getUTCFullYear();
  const month = nowLocal.getUTCMonth();
  const day = nowLocal.getUTCDate();
  const mmdd = nowLocal.toISOString().slice(5, 10); // MM-DD
  const extra = visibility === "token" ? ` AND ${TOKEN_VISIBLE_SQL}` : "";

  const minRow = await c.env.DB.prepare(
    `SELECT MIN(m.created_at) AS min_at FROM memos m WHERE m.user_id = ? AND ${LIVE_SQL}${extra}`,
  )
    .bind(userId)
    .first<{ min_at: number | null }>();
  if (minRow?.min_at == null) {
    return c.json({ today: mmdd, total: 0, years: [] });
  }

  const earliestYear = Math.max(thisYear - 30, new Date(minRow.min_at + offsetSec * 1000).getUTCFullYear());
  const rangeClauses: string[] = [];
  const rangeParams: number[] = [];
  for (let year = thisYear - 1; year >= earliestYear; year -= 1) {
    // 跳过非闰年的 2 月 29 日
    const d = new Date(Date.UTC(year, month, day));
    if (d.getUTCMonth() !== month || d.getUTCDate() !== day) continue;
    const startMs = d.getTime() - offsetSec * 1000;
    rangeClauses.push("(m.created_at >= ? AND m.created_at < ?)");
    rangeParams.push(startMs, startMs + 86_400_000);
  }
  if (!rangeClauses.length) {
    return c.json({ today: mmdd, total: 0, years: [] });
  }

  const { results } = await c.env.DB.prepare(
    `${SELECT_MEMO}
      WHERE m.user_id = ? AND ${LIVE_SQL}${extra}
        AND (${rangeClauses.join(" OR ")})
      ORDER BY m.created_at DESC
      LIMIT 100`,
  )
    .bind(userId, ...rangeParams)
    .all<MemoRow>();

  const hydrated = await hydrateMemos(c.env.DB, results);
  const byYear = new Map<number, Memo[]>();
  for (const memo of hydrated) {
    const year = new Date(memo.createdAt + offsetSec * 1000).getUTCFullYear();
    const list = byYear.get(year) ?? [];
    list.push(memo);
    byYear.set(year, list);
  }

  const years = [...byYear.entries()]
    .sort((a, b) => b[0] - a[0])
    .map(([year, memos]) => ({ year, yearsAgo: thisYear - year, memos }));

  return c.json({ today: mmdd, total: results.length, years });
});

/** 随机漫步：从活跃笔记中随机抽取，支持按标签筛选与排除近期已看 ID */
knowledge.get("/review/random", requireScope("memos:read"), async (c) => {
  const userId = c.get("user").id;
  const visibility = visibilityOf(c);
  const limit = Math.min(Math.max(Number(c.req.query("limit")) || 5, 1), 20);
  const tag = c.req.query("tag")?.trim().replace(/^#/, "") || null;
  const exclude = (c.req.query("exclude") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .slice(0, 60);

  const baseWhere = [`m.user_id = ?`, LIVE_SQL];
  const baseParams: unknown[] = [userId];
  if (visibility === "token") baseWhere.push(TOKEN_VISIBLE_SQL);
  if (tag) {
    baseWhere.push("EXISTS (SELECT 1 FROM memo_tags t WHERE t.memo_id = m.id AND t.tag = ?)");
    baseParams.push(tag);
  }

  const countRow = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM memos m WHERE ${baseWhere.join(" AND ")}`)
    .bind(...baseParams)
    .first<{ n: number }>();
  const totalEligible = countRow?.n ?? 0;
  if (totalEligible === 0) return c.json({ memos: [], totalEligible: 0 });

  const withExcludeWhere = [...baseWhere];
  const withExcludeParams = [...baseParams];
  if (exclude.length) {
    withExcludeWhere.push(`m.id NOT IN (${exclude.map(() => "?").join(",")})`);
    withExcludeParams.push(...exclude);
  }

  let { results } = await c.env.DB.prepare(
    `${SELECT_MEMO} WHERE ${withExcludeWhere.join(" AND ")} ORDER BY RANDOM() LIMIT ?`,
  )
    .bind(...withExcludeParams, limit)
    .all<MemoRow>();

  // 排除后不够且库里还有其他笔记时，放开排除列表再补齐一轮，保证“换一批”总有内容
  if (results.length < Math.min(limit, totalEligible) && exclude.length > 0) {
    const picked = new Set(results.map((r) => r.id));
    const need = Math.min(limit, totalEligible) - results.length;
    const fallbackWhere = [...baseWhere];
    const fallbackParams = [...baseParams];
    if (picked.size) {
      fallbackWhere.push(`m.id NOT IN (${[...picked].map(() => "?").join(",")})`);
      fallbackParams.push(...picked);
    }
    const more = await c.env.DB.prepare(
      `${SELECT_MEMO} WHERE ${fallbackWhere.join(" AND ")} ORDER BY RANDOM() LIMIT ?`,
    )
      .bind(...fallbackParams, need)
      .all<MemoRow>();
    results = [...results, ...more.results];
  }

  return c.json({ memos: await hydrateMemos(c.env.DB, results), totalEligible });
});
