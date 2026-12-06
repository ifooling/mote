// Web 端图片附件：multipart 上传 → R2 → attachments 行，以及读取 / 删除接口和「自动描述」开关。
// 微信收到的图片 / 语音走 worker/wechat/media.ts；两边共用 attachments 表，读取接口也只有这一个。
import { Hono, type Context } from "hono";
import type { AppEnv, Env } from "./env";
import { requireScope, requireUser } from "./auth";
import { getMemo, MemoError, TOKEN_VISIBLE_SQL, type Visibility } from "./memo-service";
import { maskPrivate } from "./privacy";
import { ftsStatements, indexMemos } from "./search";
import { describeImage, isImageDescriptionEnabled } from "./wechat/media";
import { sniffImage } from "./lib/image";
import { computeMemoProps } from "../shared/props";
import { ATTACHMENT_ID_RE, MAX_IMAGES, MAX_IMAGE_BYTES, MAX_UPLOAD_BYTES } from "../shared/attachments";

export const attachments = new Hono<AppEnv>();

attachments.onError((err, c) => {
  if (err instanceof MemoError) return c.json({ error: err.message }, err.status);
  throw err;
});

/** 上传前的元数据；文件本体在写 R2 时才读一次，避免 9 张大图同时留在内存里 */
interface Staged {
  file: File;
  attId: string;
  key: string;
  mime: string;
  size: number;
  /** id 是浏览器给的吗（给了才需要查重） */
  clientId: boolean;
}

/**
 * POST /memos、PATCH /memos/:id 的请求体：JSON，或 multipart（`content` + 若干 `images`）。
 * 每个图片 part 的文件名就是正文里的附件 id（浏览器先生成，正文里已经写好了地址）。
 */
export async function readMemoInput(c: Context<AppEnv>): Promise<{ content?: string; images: File[] }> {
  const contentType = c.req.header("content-type") ?? "";
  if (contentType.includes("multipart/form-data")) {
    // 先看声明的大小：整个 multipart 会被解析进内存，超大请求没必要真的解出来再报错
    const declared = Number(c.req.header("content-length") ?? 0);
    if (declared > MAX_UPLOAD_BYTES + 1024 * 1024) {
      throw new MemoError(400, `一次上传的图片总大小不能超过 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB，请分批保存`);
    }
    const form = await c.req.formData().catch(() => null);
    if (!form) throw new MemoError(400, "请求格式不对");
    const content = form.get("content");
    const images: File[] = [];
    for (const value of form.getAll("images")) {
      if (typeof value === "object" && value !== null && "size" in value && "arrayBuffer" in value && (value as File).size > 0) {
        images.push(value as File);
      }
    }
    return { content: typeof content === "string" ? content : undefined, images };
  }
  const body = (await c.req.json().catch(() => ({}))) as { content?: string };
  return { content: body.content, images: [] };
}

/** 浏览器先在正文里写了图片地址，复用它的 id；API 直传的文件名不是 UUID，就自己生成 */
async function assertIdsFree(db: D1Database, staged: Staged[]) {
  const ids = staged.filter((s) => s.clientId).map((s) => s.attId);
  if (!ids.length) return;
  const { results } = await db
    .prepare(`SELECT id FROM attachments WHERE id IN (${ids.map(() => "?").join(",")})`)
    .bind(...ids)
    .all<{ id: string }>();
  if (results.length) throw new MemoError(400, "图片 id 已被占用，请重新选择图片");
}

/** 校验格式和体积，算好 R2 key；这一步还不写任何东西，所以失败时不需要清理 */
export async function stageImages(env: Env, userId: string, memoId: string, files: File[]): Promise<Staged[]> {
  if (!files.length) return [];
  if (!env.MEDIA) throw new MemoError(400, "没有绑定 R2 存储，无法上传图片");
  if (files.length > MAX_IMAGES) throw new MemoError(400, `一次最多上传 ${MAX_IMAGES} 张图片`);
  const staged: Staged[] = [];
  const seen = new Set<string>();
  let total = 0;
  for (const file of files) {
    if (file.size > MAX_IMAGE_BYTES) {
      throw new MemoError(400, `单张图片不能超过 ${MAX_IMAGE_BYTES / 1024 / 1024} MB`);
    }
    total += file.size;
    if (total > MAX_UPLOAD_BYTES) {
      throw new MemoError(400, `一次上传的图片总大小不能超过 ${MAX_UPLOAD_BYTES / 1024 / 1024} MB，请分批保存`);
    }
    // 只需读取前 12 字节即可嗅探位图魔数，避免将多张大图同时读入内存
    const info = sniffImage(new Uint8Array(await file.slice(0, 12).arrayBuffer()));
    if (!info) throw new MemoError(400, "只支持 JPG / PNG / GIF / WebP / AVIF 图片");
    const given = ATTACHMENT_ID_RE.test(file.name) ? file.name.toLowerCase() : null;
    const attId = given ?? crypto.randomUUID();
    if (seen.has(attId)) throw new MemoError(400, "图片 id 重复");
    seen.add(attId);
    staged.push({
      file,
      attId,
      key: `u/${userId}/${memoId}/${attId}.${info.ext}`,
      mime: info.mime,
      size: file.size,
      clientId: given !== null,
    });
  }
  await assertIdsFree(env.DB, staged);
  return staged;
}

/** 写 R2；任一张失败就把已写入的删掉，不留孤儿对象 */
export async function uploadImages(env: Env, staged: Staged[]) {
  const done: Staged[] = [];
  try {
    for (const s of staged) {
      await env.MEDIA!.put(s.key, await s.file.arrayBuffer(), { httpMetadata: { contentType: s.mime } });
      done.push(s);
    }
  } catch (e) {
    await discardImages(env, done).catch(() => {});
    throw e;
  }
}

export function discardImages(env: Env, staged: Staged[]) {
  if (!staged.length || !env.MEDIA) return Promise.resolve();
  return env.MEDIA.delete(staged.map((s) => s.key));
}

export function insertImageStatements(
  db: D1Database,
  userId: string,
  memoId: string,
  staged: Staged[],
  now = Date.now(),
): D1PreparedStatement[] {
  return staged.map((s) =>
    db
      .prepare(
        `INSERT INTO attachments (id, memo_id, user_id, kind, r2_key, mime, size, created_at)
         VALUES (?, ?, ?, 'image', ?, ?, ?, ?)`,
      )
      .bind(s.attId, memoId, userId, s.key, s.mime, s.size, now),
  );
}

export async function insertImages(db: D1Database, userId: string, memoId: string, staged: Staged[]) {
  if (!staged.length) return;
  await db.batch(insertImageStatements(db, userId, memoId, staged));
}

/** 预估正文改动后会删掉多少张行内图片，供 assertImageRoom 准确校验「删图换图」上限 */
export async function countPrunedInlineImages(
  db: D1Database,
  userId: string,
  memoId: string,
  oldContent: string,
  newContent: string,
): Promise<number> {
  if (!oldContent) return 0;
  const { results } = await db
    .prepare(
      `SELECT id FROM attachments
        WHERE memo_id = ? AND user_id = ? AND kind = 'image' AND instr(?, id) > 0`,
    )
    .bind(memoId, userId, oldContent)
    .all<{ id: string }>();
  return results.filter((r) => !newContent.includes(r.id)).length;
}

/** 每条笔记的图片总数上限；memo 不存在时按 404 报，省得白传一遍文件 */
export async function assertImageRoom(
  db: D1Database,
  memoId: string,
  userId: string,
  adding: number,
  opts: { pruning?: number; visibility?: Visibility } = {},
) {
  if (adding <= 0) return;
  const extra = opts.visibility === "token" ? ` AND ${TOKEN_VISIBLE_SQL}` : "";
  const row = await db
    .prepare(
      `SELECT (SELECT COUNT(*) FROM attachments WHERE memo_id = m.id AND kind = 'image') AS n
         FROM memos m WHERE m.id = ? AND m.user_id = ? AND m.deleted_at IS NULL${extra}`,
    )
    .bind(memoId, userId)
    .first<{ n: number }>();
  if (!row) throw new MemoError(404, "不存在");
  const effective = Math.max(0, row.n - (opts.pruning ?? 0));
  if (effective + adding > MAX_IMAGES) throw new MemoError(400, `每条笔记最多 ${MAX_IMAGES} 张图片`);
}

/**
 * 正文里的图片行被删掉后，清掉对应的附件行和 R2 文件。
 * 只看「旧正文里有、新正文里没有」的图片，微信等不在正文里的附件永远不参与。
 */
export async function pruneInlineImages(env: Env, userId: string, memoId: string, oldContent: string, newContent: string) {
  if (!oldContent) return;
  const { results } = await env.DB.prepare(
    `SELECT id, r2_key FROM attachments
      WHERE memo_id = ? AND user_id = ? AND kind = 'image' AND instr(?, id) > 0`,
  )
    .bind(memoId, userId, oldContent)
    .all<{ id: string; r2_key: string | null }>();
  const stale = results.filter((r) => !newContent.includes(r.id));
  if (!stale.length) return;
  await env.DB.batch(
    stale.map((r) => env.DB.prepare("DELETE FROM attachments WHERE id = ? AND user_id = ?").bind(r.id, userId)),
  );
  const keys = stale.map((r) => r.r2_key).filter((k): k is string => !!k);
  if (keys.length && env.MEDIA) await env.MEDIA.delete(keys);
}

/** 设置页的「上传图片时自动描述」开关，默认关（一次描述约 30–45 neurons） */
export async function getDescribeUploads(db: D1Database, userId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT describe_uploads FROM user_settings WHERE user_id = ?")
    .bind(userId)
    .first<{ describe_uploads: number | null }>();
  return row?.describe_uploads === 1;
}

/**
 * 后台给刚上传的图片生成描述：写回 attachments.description，然后重新索引这条 memo
 * （描述也参与全文检索和向量）。隐私 memo 不送进模型。
 */
export function scheduleDescribeUploads(
  env: Env,
  ctx: { waitUntil(p: Promise<unknown>): void },
  userId: string,
  memoId: string,
  staged: Staged[],
) {
  if (!staged.length || !isImageDescriptionEnabled(env)) return;
  ctx.waitUntil(
    (async () => {
      if (!(await getDescribeUploads(env.DB, userId))) return;
      const row = await env.DB.prepare("SELECT content, is_private FROM memos WHERE id = ? AND user_id = ? AND deleted_at IS NULL")
        .bind(memoId, userId)
        .first<{ content: string; is_private: number }>();
      if (!row || row.is_private === 1) return;
      let described = 0;
      for (const s of staged) {
        const obj = await env.MEDIA?.get(s.key);
        if (!obj) continue;
        const text = await describeImage(env, new Uint8Array(await obj.arrayBuffer()), s.mime);
        if (!text) continue;
        await env.DB.prepare("UPDATE attachments SET description = ? WHERE id = ? AND user_id = ?")
          .bind(text, s.attId, userId)
          .run();
        described++;
      }
      if (!described) return;
      // 视觉描述耗时较长：回查最新正文与状态，避免用旧正文覆盖用户并发编辑结果，或给已隐私/已归档/已删除笔记建索引
      const fresh = await env.DB.prepare(
        "SELECT content, created_at, is_private, archived_at FROM memos WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
      )
        .bind(memoId, userId)
        .first<{ content: string; created_at: number; is_private: number; archived_at: number | null }>();
      if (!fresh || fresh.is_private === 1 || fresh.archived_at !== null) return;
      await indexMemos(env, [{ id: memoId, user_id: userId, content: fresh.content, created_at: fresh.created_at }]);
    })().catch((e) => console.error("describe uploads failed", memoId, e)),
  );
}

/** 附件库的正文摘要：去掉图片 / 链接语法和 Markdown 标记，压成一行 */
function memoPreview(text: string | null | undefined): string {
  if (!text) return "";
  return text
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, " ")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#>*_`~]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

type AttachmentKindFilter = "image" | "voice" | "file" | "all";

/**
 * 附件库：按创建时间倒序分页。收录归档笔记里的附件，但排除回收站（软删除期间不展示，
 * 彻底删除时文件才会一并清掉）。kind=file 预留给未来图片 / 语音之外的附件类型。
 */
attachments.get("/attachments", requireScope("memos:read"), async (c) => {
  const userId = c.get("user").id;
  const isToken = c.get("auth").kind === "token";
  const rawKind = c.req.query("kind");
  const kind: AttachmentKindFilter =
    rawKind === "image" || rawKind === "voice" || rawKind === "file" ? rawKind : "all";
  const limit = Math.min(Math.max(Number(c.req.query("limit")) || 60, 1), 120);

  const where = ["a.user_id = ?", "m.deleted_at IS NULL"];
  if (isToken) where.push(TOKEN_VISIBLE_SQL);
  const params: unknown[] = [userId];
  if (kind === "image" || kind === "voice") {
    where.push("a.kind = ?");
    params.push(kind);
  } else if (kind === "file") {
    where.push("a.kind NOT IN ('image', 'voice')");
  }

  const rawCursor = c.req.query("cursor");
  if (rawCursor) {
    const [ts, id] = rawCursor.split("_");
    const at = Number(ts);
    if (!Number.isFinite(at) || !id) return c.json({ error: "cursor 格式不对" }, 400);
    where.push("(a.created_at < ? OR (a.created_at = ? AND a.id < ?))");
    params.push(at, at, id);
  }

  const countPrivate = isToken ? ` AND ${TOKEN_VISIBLE_SQL}` : "";
  const listStmt = c.env.DB.prepare(
    `SELECT a.id, a.memo_id, a.kind, a.mime, a.size, a.duration_ms, a.description, a.created_at,
            CASE WHEN a.r2_key IS NULL THEN 0 ELSE 1 END AS has_file,
            CASE WHEN a.playback_key IS NULL THEN 0 ELSE 1 END AS playable,
            SUBSTR(CASE WHEN m.is_private = 1 THEN COALESCE(m.masked_content, '••••') ELSE m.content END, 1, 500) AS memo_content,
            m.created_at AS memo_created_at, m.archived_at AS memo_archived_at
       FROM attachments a JOIN memos m ON m.id = a.memo_id
      WHERE ${where.join(" AND ")}
      ORDER BY a.created_at DESC, a.id DESC LIMIT ?`,
  ).bind(...params, limit + 1);
  // 翻页（携带 cursor）时不再重复全表聚合 COUNT/SUM，显著减少 D1 行读
  const batchStmts = rawCursor
    ? [listStmt]
    : [
        listStmt,
        c.env.DB.prepare(
          `SELECT COUNT(*) AS total,
                  COALESCE(SUM(CASE WHEN a.kind = 'image' THEN 1 ELSE 0 END), 0) AS image,
                  COALESCE(SUM(CASE WHEN a.kind = 'voice' THEN 1 ELSE 0 END), 0) AS voice,
                  COALESCE(SUM(CASE WHEN a.kind NOT IN ('image', 'voice') THEN 1 ELSE 0 END), 0) AS file
             FROM attachments a JOIN memos m ON m.id = a.memo_id
            WHERE a.user_id = ? AND m.deleted_at IS NULL${countPrivate}`,
        ).bind(userId),
      ];
  const [listRes, countsRes] = await c.env.DB.batch(batchStmts);

  interface Row {
    id: string;
    memo_id: string;
    kind: string;
    mime: string | null;
    size: number | null;
    duration_ms: number | null;
    description: string | null;
    created_at: number;
    has_file: number;
    playable: number;
    memo_content: string | null;
    memo_created_at: number;
    memo_archived_at: number | null;
  }
  interface CountRow {
    total: number;
    image: number;
    voice: number;
    file: number;
  }

  const rows = listRes.results as Row[];
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  const countsRow = countsRes ? ((countsRes.results[0] as CountRow | undefined) ?? { total: 0, image: 0, voice: 0, file: 0 }) : null;

  return c.json({
    attachments: page.map((r) => ({
      id: r.id,
      memoId: r.memo_id,
      kind: r.kind === "image" ? "image" : r.kind === "voice" ? "voice" : "file",
      mime: r.mime,
      size: r.size,
      durationMs: r.duration_ms,
      description: r.description,
      createdAt: r.created_at,
      hasFile: r.has_file === 1,
      playable: r.playable === 1,
      memoExcerpt: memoPreview(r.memo_content),
      memoCreatedAt: r.memo_created_at,
      memoArchived: r.memo_archived_at !== null,
    })),
    nextCursor: rows.length > limit && last ? `${last.created_at}_${last.id}` : null,
    ...(countsRow
      ? { counts: { all: countsRow.total, image: countsRow.image, voice: countsRow.voice, file: countsRow.file } }
      : {}),
  });
});

/** 附件文件：校验归属后从 R2 读取（Token 不可访问隐私或回收站附件）。id 不可变，可以长缓存 */
attachments.get("/attachments/:id", requireScope("memos:read"), async (c) => {
  const isToken = c.get("auth").kind === "token";
  const tokenGuard = isToken ? ` AND ${TOKEN_VISIBLE_SQL} AND m.deleted_at IS NULL` : "";
  const att = await c.env.DB.prepare(
    `SELECT a.r2_key, a.playback_key, a.mime
       FROM attachments a JOIN memos m ON m.id = a.memo_id
      WHERE a.id = ? AND a.user_id = ?${tokenGuard}`,
  )
    .bind(c.req.param("id"), c.get("user").id)
    .first<{ r2_key: string | null; playback_key: string | null; mime: string | null }>();
  const key = c.req.query("playback") ? att?.playback_key : att?.r2_key;
  if (!att || !key || !c.env.MEDIA) return c.json({ error: "不存在" }, 404);
  const obj = await c.env.MEDIA.get(key);
  if (!obj) return c.json({ error: "不存在" }, 404);
  const contentType = obj.httpMetadata?.contentType ?? att.mime ?? "application/octet-stream";
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Cache-Control": "private, max-age=3600",
    "X-Content-Type-Options": "nosniff",
    "Content-Security-Policy": "default-src 'none'; sandbox",
  };
  if (!contentType.startsWith("image/") && !contentType.startsWith("audio/")) {
    headers["Content-Disposition"] = "attachment";
  }
  return new Response(obj.body, { headers });
});

/** 删除单个附件（网页 / Token 都行，Token 不可操作隐私笔记）；返回更新后的 memo，前端直接用 */
attachments.delete("/attachments/:id", requireScope("memos:write"), async (c) => {
  const user = c.get("user");
  const visibility: Visibility = c.get("auth").kind === "session" ? "owner" : "token";
  const row = await c.env.DB.prepare("SELECT id, memo_id, r2_key, playback_key FROM attachments WHERE id = ? AND user_id = ?")
    .bind(c.req.param("id"), user.id)
    .first<{ id: string; memo_id: string; r2_key: string | null; playback_key: string | null }>();
  if (!row) return c.json({ error: "不存在" }, 404);
  const memo = await c.env.DB.prepare(
    `SELECT content, created_at, is_private, archived_at
       FROM memos m WHERE m.id = ? AND m.user_id = ? AND m.deleted_at IS NULL${visibility === "token" ? ` AND ${TOKEN_VISIBLE_SQL}` : ""}`,
  )
    .bind(row.memo_id, user.id)
    .first<{ content: string; created_at: number; is_private: number; archived_at: number | null }>();
  if (!memo) return c.json({ error: "不存在" }, 404);
  // 若该图片是正文内联图，顺手清理 Markdown 坏链，避免卡片里留破图图标
  const escapedId = row.id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const inlineRe = new RegExp(`!\\[[^\\]]*\\]\\([^)]*${escapedId}[^)]*\\)`, "g");
  const cleanedContent = memo.content.includes(row.id)
    ? memo.content.replace(inlineRe, "").replace(/\n{3,}/g, "\n\n").trim()
    : memo.content;

  // memo 不允许空正文：正文为空时，最后一张图片是它存在的唯一理由
  const rest = await c.env.DB.prepare("SELECT COUNT(*) AS n FROM attachments WHERE memo_id = ? AND id <> ?")
    .bind(row.memo_id, row.id)
    .first<{ n: number }>();
  if (!cleanedContent.trim() && !(rest?.n ?? 0)) return c.json({ error: "正文为空时不能删除最后一张图片" }, 400);

  const stmts: D1PreparedStatement[] = [
    c.env.DB.prepare("DELETE FROM attachments WHERE id = ? AND user_id = ?").bind(row.id, user.id),
  ];
  if (cleanedContent !== memo.content) {
    const isPrivate = memo.is_private === 1;
    const masked = isPrivate ? maskPrivate(cleanedContent) : null;
    const props = computeMemoProps(cleanedContent);
    stmts.push(
      c.env.DB.prepare(
        "UPDATE memos SET content = ?, masked_content = ?, props = ?, updated_at = ?, vector_hash = NULL WHERE id = ? AND user_id = ?",
      ).bind(cleanedContent, masked, JSON.stringify(props), Date.now(), row.memo_id, user.id),
    );
    if (!memo.archived_at) {
      stmts.push(...ftsStatements(c.env.DB, row.memo_id, user.id, isPrivate ? masked! : cleanedContent));
    }
  }
  await c.env.DB.batch(stmts);

  const keys = [row.r2_key, row.playback_key].filter((k): k is string => !!k);
  if (keys.length && c.env.MEDIA) {
    c.executionCtx.waitUntil(c.env.MEDIA.delete(keys).catch((e) => console.error("attachment delete r2 failed", row.id, e)));
  }

  const fresh = await getMemo(c.env.DB, user.id, row.memo_id, { state: "all", visibility });
  if (fresh && memo.is_private === 0 && !memo.archived_at) {
    // 描述没了，正常非隐私 memo 的全文索引和向量要跟着重算
    c.executionCtx.waitUntil(
      indexMemos(c.env, [{ id: fresh.id, user_id: user.id, content: cleanedContent, created_at: memo.created_at }]).catch((e) =>
        console.error("index failed", fresh.id, e),
      ),
    );
  }
  return c.json({ memo: fresh });
});

attachments.get("/settings/uploads", requireUser, async (c) =>
  c.json({
    describe: await getDescribeUploads(c.env.DB, c.get("user").id),
    enabled: isImageDescriptionEnabled(c.env),
  }),
);

attachments.put("/settings/uploads", requireUser, async (c) => {
  if (!isImageDescriptionEnabled(c.env)) {
    return c.json({ error: "管理员已全局关闭 AI 图片描述功能" }, 403);
  }
  const { describe } = (await c.req.json().catch(() => ({}))) as { describe?: boolean };
  if (typeof describe !== "boolean") return c.json({ error: "describe 需要是布尔值" }, 400);
  const userId = c.get("user").id;
  await c.env.DB.prepare(
    `INSERT INTO user_settings (user_id, describe_uploads, updated_at) VALUES (?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET describe_uploads = excluded.describe_uploads, updated_at = excluded.updated_at`,
  )
    .bind(userId, describe ? 1 : 0, Date.now())
    .run();
  return c.json({ describe, enabled: true });
});
