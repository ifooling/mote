import { Hono, type Context } from "hono";
import type { AppEnv, Source } from "./env";
import { requireScope, requireUser } from "./auth";
import {
  assertImageRoom,
  countPrunedInlineImages,
  discardImages,
  insertImageStatements,
  pruneInlineImages,
  readMemoInput,
  scheduleDescribeUploads,
  stageImages,
  uploadImages,
} from "./attachments";
import {
  buildFilter,
  createMemo,
  getDefaultVisibility,
  getMemo,
  hydrateMemos,
  isMemoSort,
  isMemoState,
  listMemos,
  listTags,
  MemoError,
  memoStateCounts,
  purgeMemo,
  resolveMemoId,
  restoreMemo,
  SELECT_MEMO,
  setArchived,
  setPinned,
  TOKEN_VISIBLE_SQL,
  trashMemo,
  updateMemo,
  type MemoRow,
  type Visibility,
} from "./memo-service";
import {
  createView,
  deleteView,
  getView,
  listViews,
  parseViewFilterInput,
  reorderViews,
  updateView,
} from "./memo-views";
import { parseSearchQuery } from "../shared/search-query";
import { legacyLensToView } from "./builtin-views";
import {
  combineFilterNodes,
  filterStateToNode,
  hasPrivateCondition,
  type FilterNode,
} from "../shared/filter";
import { applyPrivate, maskPrivate } from "./privacy";
import { withChannelTags } from "./auto-tags";
import {
  attachmentDescriptionsText,
  ftsStatements,
  indexMemos,
  indexStatus,
  related,
  scheduleIndex,
  scheduleRemove,
  search,
  startIndexJob,
  type SearchMode,
} from "./search";
import { scheduleWarmLinkMetadata } from "./link-metadata";

/** 网页会话记为 web；Token 调用可用 X-Mote-Source 标明 cli，否则记为 api */
function sourceOf(c: Context<AppEnv>): Source {
  if (c.get("auth").kind === "session") return "web";
  return c.req.header("X-Mote-Source") === "cli" ? "cli" : "api";
}

/** 网页会话能看到全部（隐私 memo 返回遮挡文本）；Token 看不到隐私 memo */
const visibilityOf = (c: Context<AppEnv>): Visibility => (c.get("auth").kind === "session" ? "owner" : "token");

/** 校验 tz（Date#getTimezoneOffset 分钟数），限制在 [-840, 840] 内防止极端值导致 Date 溢出 500 */
function parseTz(raw: string | undefined): number {
  const n = Number(raw);
  return Number.isFinite(n) && Math.abs(n) <= 840 ? Math.trunc(n) : 0;
}

const DAY_MS = 24 * 3600 * 1000;

/**
 * 把「本地日期 / 月份 + tz 偏移」转成毫秒区间（含头不含尾）。
 * tz 与 Date#getTimezoneOffset 一致：UTC 比本地快多少分钟。格式不对返回 null，
 * 免得把写错的 day / month 悄悄当成「不过滤」。
 */
function localRange(value: string | undefined, unit: "day" | "month", offsetSec: number) {
  const m = value?.match(unit === "day" ? /^(\d{4})-(\d{2})-(\d{2})$/ : /^(\d{4})-(\d{2})$/);
  if (!m) return null;
  const year = Number(m[1]);
  const month = Number(m[2]);
  const date = unit === "day" ? Number(m[3]) : 1;
  if (year < 1970 || year > 2999 || month < 1 || month > 12 || date < 1) return null;
  const startLocal = Date.UTC(year, month - 1, date);
  // 2 月 31 日这类溢出日期会悄悄滚到下个月，先挡掉
  if (unit === "day" && new Date(startLocal).getUTCDate() !== date) return null;
  const endLocal = unit === "day" ? startLocal + DAY_MS : Date.UTC(year, month, 1);
  return { key: value as string, start: startLocal - offsetSec * 1000, end: endLocal - offsetSec * 1000 };
}

export const memos = new Hono<AppEnv>();

memos.onError((err, c) => {
  if (err instanceof MemoError) return c.json({ error: err.message }, err.status);
  throw err;
});

const MODES: SearchMode[] = ["hybrid", "keyword", "semantic"];

memos.get("/memos", requireScope("memos:read"), async (c) => {
  const { q, tag, cursor, mode, sort, order_by, lens, state: rawState, day, view: viewParam } = c.req.query();
  // 旧链接的 #lens=private 映射到内置视图；其余 lens 值忽略
  const viewId = viewParam || legacyLensToView(lens);
  const userId = c.get("user").id;
  const visibility = visibilityOf(c);
  // 归档 / 回收站只看列表，不参与混合检索（搜索索引里没有回收站内容）
  const state = isMemoState(rawState) && rawState !== "active" ? rawState : null;
  // 设置页的「公开笔记」列表：只看 visibility = public 的 memo
  const publicOnly = c.req.query("visibility") === "public";
  // 搜索语法里的日期按用户本地日期解析
  const tz = parseTz(c.req.query("tz"));
  // 日历的当日时间线：day = YYYY-MM-DD + tz（分钟），按创建时间的本地日期筛
  const range = day ? localRange(day, "day", -tz * 60) : null;
  if (day && !range) return c.json({ error: "day 格式应为 YYYY-MM-DD" }, 400);

  // 保存视图：服务端按 id 取回 filter_json，避免客户端伪造筛选条件
  const saved = viewId ? await getView(c.env.DB, userId, viewId) : null;
  if (viewId && !saved) return c.json({ error: "视图不存在" }, 404);

  // order_by 是列表请求参数；视图里的 sort 只作为默认值
  const orderBy = isMemoSort(order_by) ? order_by : undefined;
  const searchState = parseSearchQuery(q);
  // hybrid 只把语法条件交给 SQL，自由文本用于召回；视图条件始终作为基础过滤
  const searchNodes: FilterNode[] = [];
  if (saved?.filter.root) searchNodes.push(saved.filter.root);
  searchNodes.push(filterStateToNode(searchState, { includeText: false }));
  if (publicOnly) {
    const publicNode: FilterNode = { kind: "condition", field: "visibility", op: "eq", value: "public" };
    searchNodes.push(publicNode);
  }
  const searchFilter = combineFilterNodes(...searchNodes);

  // 隐私 memo 不进全文 / 向量索引；隐私内置视图或 is:secret 语法下退回本地子串匹配
  const privateSearch = hasPrivateCondition(saved?.filter.root) || searchState.privateOnly;
  if (!state && searchState.text.trim() && mode !== "legacy" && !privateSearch) {
    return c.json(
      await search(c.env, userId, {
        q: searchState.text,
        tag,
        filter: searchFilter,
        mode: MODES.includes(mode as SearchMode) ? (mode as SearchMode) : "hybrid",
        sort: sort === "time" ? "time" : "relevance",
        order: orderBy ?? saved?.sort,
        limit: Math.min(Math.max(Math.trunc(Number(c.req.query("limit"))) || 50, 1), 100),
        visibility,
        tz,
      }),
    );
  }
  return c.json(
    await listMemos(c.env.DB, userId, {
      q,
      tag,
      cursor,
      visibility,
      publicOnly,
      viewFilter: saved?.filter.root,
      sort: orderBy ?? saved?.sort,
      state: state ?? "active",
      from: range?.start,
      to: range?.end,
      tz,
      limit: Number(c.req.query("limit")),
    }),
  );
});

/** 侧栏的保存视图：按 position 排序，count 是当前筛选下的条数 */
memos.get("/views", requireScope("memos:read"), async (c) =>
  c.json({
    views: await listViews(c.env.DB, c.get("user").id, visibilityOf(c), parseTz(c.req.query("tz"))),
  }),
);

memos.post("/views", requireScope("memos:write"), async (c) => {
  const body = await c.req
    .json<{ name?: unknown; filter?: unknown; sort?: unknown; icon?: unknown }>()
    .catch(() => ({ name: undefined, filter: undefined, sort: undefined, icon: undefined }));
  return c.json({ view: await createView(c.env.DB, c.get("user").id, body) }, 201);
});

memos.get("/views/:id", requireScope("memos:read"), async (c) => {
  const view = await getView(c.env.DB, c.get("user").id, c.req.param("id"));
  if (!view) return c.json({ error: "视图不存在" }, 404);
  return c.json({ view });
});

/** 校验视图 filter，返回当前匹配条数；供编辑器“验证”按钮使用 */
memos.post("/views/validate", requireScope("memos:write"), async (c) => {
  const body = await c.req.json<{ filter?: unknown }>().catch(() => ({ filter: undefined }));
  const filter = parseViewFilterInput(body.filter);
  const tz = parseTz(c.req.query("tz"));
  const f = buildFilter(c.get("user").id, undefined, undefined, {
    viewFilter: filter.root,
    state: "active",
    visibility: visibilityOf(c),
    tz,
  });
  const counted = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM memos m WHERE ${f.sql}`)
    .bind(...f.params)
    .first<{ n: number }>();
  return c.json({ ok: true, count: counted?.n ?? 0 });
});

/** 预览视图：返回匹配条数和前 5 条，避免保存后才发现筛选写错 */
memos.post("/views/preview", requireScope("memos:write"), async (c) => {
  const body = await c.req.json<{ filter?: unknown }>().catch(() => ({ filter: undefined }));
  const filter = parseViewFilterInput(body.filter);
  const tz = parseTz(c.req.query("tz"));
  const f = buildFilter(c.get("user").id, undefined, undefined, {
    viewFilter: filter.root,
    state: "active",
    visibility: visibilityOf(c),
    tz,
  });
  const [counted, listed] = await Promise.all([
    c.env.DB.prepare(`SELECT COUNT(*) AS n FROM memos m WHERE ${f.sql}`).bind(...f.params).first<{ n: number }>(),
    c.env.DB.prepare(`${SELECT_MEMO} WHERE ${f.sql} ORDER BY m.created_at DESC, m.id DESC LIMIT 5`)
      .bind(...f.params)
      .all<MemoRow>(),
  ]);
  return c.json({ count: counted?.n ?? 0, memos: await hydrateMemos(c.env.DB, listed.results) });
});

/** 重排要在 /views/:id 之前；目前只用一个端点接收完整的 id 顺序 */
memos.put("/views/order", requireScope("memos:write"), async (c) => {
  const body = await c.req.json<{ ids?: unknown }>().catch(() => ({ ids: undefined }));
  return c.json({
    views: await reorderViews(
      c.env.DB,
      c.get("user").id,
      body.ids,
      visibilityOf(c),
      parseTz(c.req.query("tz")),
    ),
  });
});

memos.patch("/views/:id", requireScope("memos:write"), async (c) => {
  const body = await c.req
    .json<{ name?: unknown; filter?: unknown; sort?: unknown; icon?: unknown }>()
    .catch(() => ({ name: undefined, filter: undefined, sort: undefined, icon: undefined }));
  return c.json({
    view: await updateView(c.env.DB, c.get("user").id, c.req.param("id"), body, visibilityOf(c)),
  });
});

memos.delete("/views/:id", requireScope("memos:write"), async (c) => {
  await deleteView(c.env.DB, c.get("user").id, c.req.param("id"));
  return c.json({ ok: true });
});

/** 侧栏的归档 / 回收站条数 */
memos.get("/memos/counts", requireScope("memos:read"), async (c) =>
  c.json(await memoStateCounts(c.env.DB, c.get("user").id, visibilityOf(c))),
);

memos.get("/memos/:id", requireScope("memos:read"), async (c) => {
  // 归档的 memo 按 id 仍可读取（洞察引用、分享管理），回收站里的不返回
  const memo = await getMemo(c.env.DB, c.get("user").id, c.req.param("id"), {
    visibility: visibilityOf(c),
    state: "all",
  });
  if (!memo) return c.json({ error: "不存在" }, 404);
  return c.json({ memo });
});

/** 隐私 memo 的原文：只给网页会话（显示原文、编辑时用）；归档区里也可以看 */
memos.get("/memos/:id/raw", requireUser, async (c) => {
  const memo = await getMemo(c.env.DB, c.get("user").id, c.req.param("id"), { raw: true, state: "any" });
  if (!memo) return c.json({ error: "不存在" }, 404);
  return c.json({ content: memo.content });
});

/** 用户手动改视图标记（目前仅支持 private 隐私标记） */
memos.put("/memos/:id/labels/:label", requireUser, async (c) => {
  const user = c.get("user");
  const id = c.req.param("id");
  const label = c.req.param("label");
  // 视图模型合并后只保留手动隐私标记一个标签
  if (label !== "private") return c.json({ error: "没有这个标记" }, 400);
  const body = await c.req.json<{ value?: boolean }>().catch(() => null);
  if (!body || typeof body.value !== "boolean") return c.json({ error: "value 必须是布尔值" }, 400);
  const { value } = body;
  const row = await c.env.DB.prepare(
    "SELECT content, created_at, archived_at FROM memos WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
  )
    .bind(id, user.id)
    .first<{ content: string; created_at: number; archived_at: number | null }>();
  if (!row) return c.json({ error: "不存在" }, 404);
  if (label === "private") {
    if (value) {
      const masked = maskPrivate(row.content);
      await applyPrivate(c.env, id, user.id, masked);
    } else {
      const attExtra = !row.archived_at ? await attachmentDescriptionsText(c.env.DB, id) : "";
      const fts = row.archived_at ? [] : ftsStatements(c.env.DB, id, user.id, row.content + attExtra);
      await c.env.DB.batch([
        c.env.DB.prepare(
          "UPDATE memos SET is_private = 0, masked_content = NULL, vector_hash = NULL WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
        ).bind(id, user.id),
        ...fts,
      ]);
      // 仅对未归档的 memo 后台重算向量并同步全文索引
      if (!row.archived_at) {
        c.executionCtx.waitUntil(
          indexMemos(c.env, [{ id, user_id: user.id, content: row.content, created_at: row.created_at }]).catch((e) =>
            console.error("index failed", id, e),
          ),
        );
      }
    }
  }
  return c.json({ memo: await getMemo(c.env.DB, user.id, id, { state: "all" }) });
});

/** 置顶 / 取消置顶：只影响「全部笔记」时间线的置顶区 */
memos.patch("/memos/:id/pin", requireScope("memos:write"), async (c) => {
  const body = await c.req.json<{ pinned?: boolean }>().catch(() => ({ pinned: undefined }));
  const memo = await setPinned(c.env.DB, c.get("user").id, c.req.param("id"), Boolean(body.pinned), visibilityOf(c));
  return c.json({ memo });
});

/** 归档 / 取消归档：归档后的 memo 不进主时间线、搜索、公开页和洞察材料 */
memos.patch("/memos/:id/archive", requireScope("memos:write"), async (c) => {
  const body = await c.req.json<{ archived?: boolean }>().catch(() => ({ archived: undefined }));
  const userId = c.get("user").id;
  const archived = body.archived !== false;
  const memo = await setArchived(c.env.DB, userId, c.req.param("id"), archived, visibilityOf(c));
  if (archived) scheduleRemove(c.env, c.executionCtx, memo.id);
  else scheduleIndex(c.env, c.executionCtx, userId, memo);
  return c.json({ memo });
});

/** 从回收站恢复（分享链接已在删除时撤回，不会自动复活） */
memos.patch("/memos/:id/restore", requireScope("memos:write"), async (c) => {
  const user = c.get("user");
  const memo = await restoreMemo(c.env.DB, user.id, c.req.param("id"), visibilityOf(c));
  // 恢复回主时间线后重算向量（归档笔记不进索引）
  if (!memo.archivedAt) scheduleIndex(c.env, c.executionCtx, user.id, memo);
  return c.json({ memo });
});

memos.get("/memos/:id/related", requireScope("memos:read"), async (c) => {
  const userId = c.get("user").id;
  const visibility = visibilityOf(c);
  const resolvedId = await resolveMemoId(c.env.DB, userId, c.req.param("id"), {
    visibility,
    state: "all",
    allowMissing: true,
  });
  if (!resolvedId) return c.json({ memos: [] });
  if (visibility === "token") {
    const check = await c.env.DB.prepare(
      `SELECT 1 AS ok FROM memos m WHERE m.id = ? AND m.user_id = ? AND m.deleted_at IS NULL AND ${TOKEN_VISIBLE_SQL}`,
    )
      .bind(resolvedId, userId)
      .first<{ ok: number }>();
    if (!check) return c.json({ memos: [] });
  }
  const limit = Math.min(Math.max(Math.trunc(Number(c.req.query("limit"))) || 3, 1), 10);
  return c.json({ memos: await related(c.env, userId, resolvedId, limit, visibility) });
});

memos.post("/memos", requireScope("memos:write"), async (c) => {
  const { content, images } = await readMemoInput(c);
  const user = c.get("user");
  const source = sourceOf(c);
  // 默认可见性只作用于用户主动写作的入口（网页 / CLI）；MCP、微信、洞察另存一律 private
  const visibility = source === "web" || source === "cli" ? await getDefaultVisibility(c.env.DB, user.id) : "private";
  // 先把图片校验完再建 memo：坏图或超限时不会留下一条空 memo
  const id = crypto.randomUUID();
  const staged = await stageImages(c.env, user.id, id, images);
  await uploadImages(c.env, staged);
  const saved = await (async () => {
    try {
      const memo = await createMemo(
        c.env.DB,
        user.id,
        await withChannelTags(c.env.DB, user.id, source, content ?? ""),
        source,
        {
          visibility,
          allowEmpty: staged.length > 0,
          id,
          // 将附件写入合并到建 memo 的同一个 D1 事务中，失败时全量回滚不留坏图记录
          extraStatements: insertImageStatements(c.env.DB, user.id, id, staged),
        },
      );
      // 带上刚写入的附件一起返回，前端不用再拉一次
      return staged.length ? ((await getMemo(c.env.DB, user.id, memo.id)) ?? memo) : memo;
    } catch (e) {
      // memo 没建成（比如正文过长或附件入库失败）就把刚写的 R2 对象清掉
      await discardImages(c.env, staged).catch(() => {});
      throw e;
    }
  })();
  scheduleIndex(c.env, c.executionCtx, user.id, saved);
  scheduleDescribeUploads(c.env, c.executionCtx, user.id, saved.id, staged);
  scheduleWarmLinkMetadata(c.env, c.executionCtx, saved, new URL(c.req.url).origin);
  return c.json({ memo: saved }, 201);
});

memos.patch("/memos/:id", requireScope("memos:write"), async (c) => {
  const { content, images } = await readMemoInput(c);
  const user = c.get("user");
  const visibility = visibilityOf(c);
  // 正文必须显式传（哪怕是空字符串）；只传图片会把已有正文洗掉
  if (content === undefined) return c.json({ error: "缺少 content" }, 400);
  const id = (await resolveMemoId(c.env.DB, user.id, c.req.param("id"), { visibility, state: "all" }))!;
  const before = await c.env.DB.prepare(
    `SELECT content FROM memos m WHERE m.id = ? AND m.user_id = ? AND m.deleted_at IS NULL${visibility === "token" ? ` AND ${TOKEN_VISIBLE_SQL}` : ""}`,
  )
    .bind(id, user.id)
    .first<{ content: string }>();
  if (!before) return c.json({ error: "不存在" }, 404);
  // 删图换图场景：把即将随正文删除的行内图片算进可用空位，再校验上限
  const pruning = images.length ? await countPrunedInlineImages(c.env.DB, user.id, id, before.content, content) : 0;
  await assertImageRoom(c.env.DB, id, user.id, images.length, { pruning, visibility });
  const staged = await stageImages(c.env, user.id, id, images);
  await uploadImages(c.env, staged);
  const saved = await (async () => {
    try {
      const memo = await updateMemo(c.env.DB, user.id, id, content, {
        visibility,
        allowEmpty: staged.length > 0,
        // 正文更新与新增附件入库放在同一个 D1 事务中，保证原子性
        extraStatements: insertImageStatements(c.env.DB, user.id, id, staged),
      });
      return staged.length ? ((await getMemo(c.env.DB, user.id, id, { visibility, state: "all" })) ?? memo) : memo;
    } catch (e) {
      await discardImages(c.env, staged).catch(() => {});
      throw e;
    }
  })();
  // 正文里被删掉的图片行：顺手清掉附件行和 R2 文件（失败只记日志，不影响已保存的正文）
  await pruneInlineImages(c.env, user.id, id, before.content, content).catch((e) =>
    console.error("prune inline images failed", id, e),
  );
  if (!saved.archivedAt) scheduleIndex(c.env, c.executionCtx, user.id, saved);
  scheduleDescribeUploads(c.env, c.executionCtx, user.id, saved.id, staged);
  scheduleWarmLinkMetadata(c.env, c.executionCtx, saved, new URL(c.req.url).origin);
  return c.json({ memo: saved });
});

/**
 * 删除：默认软删除进回收站（30 天后自动清除）；?permanent=1 立即彻底删除。
 * 软删除时保留 R2 文件以便恢复，彻底删除时才清文件。分享链接在两种情况下都会立即失效。
 */
memos.delete("/memos/:id", requireScope("memos:write"), async (c) => {
  const userId = c.get("user").id;
  const id = c.req.param("id");
  const visibility = visibilityOf(c);
  const permanent = c.req.query("permanent") === "1";
  if (permanent) {
    const { id: resolvedId, files } = await purgeMemo(c.env.DB, userId, id, visibility);
    scheduleRemove(c.env, c.executionCtx, resolvedId);
    if (files.length && c.env.MEDIA) {
      c.executionCtx.waitUntil(
        c.env.MEDIA.delete(files).catch((e) => console.error("memo purge: R2 delete failed", resolvedId, e)),
      );
    }
    return c.json({ ok: true, permanent: true });
  }
  const { id: resolvedId, deletedAt } = await trashMemo(c.env.DB, userId, id, visibility);
  scheduleRemove(c.env, c.executionCtx, resolvedId);
  return c.json({ ok: true, deletedAt });
});

/** 语义索引状态：已索引 / 总数、补算任务是否在跑 */
memos.get("/search/status", requireScope("memos:read"), async (c) => c.json(await indexStatus(c.env, c.get("user").id)));

/** 补算缺失的向量；full = true 时重建全部 */
memos.post("/search/reindex", requireScope("memos:write"), async (c) => {
  const { full } = await c.req.json<{ full?: boolean }>().catch(() => ({ full: false }));
  return c.json(await startIndexJob(c.env, c.get("user").id, Boolean(full)));
});

memos.get("/tags", requireScope("memos:read"), async (c) =>
  c.json({ tags: await listTags(c.env.DB, c.get("user").id, visibilityOf(c)) }),
);

memos.get("/stats", requireScope("memos:read"), async (c) => {
  const userId = c.get("user").id;
  const isToken = c.get("auth").kind === "token";
  const priv = isToken ? " AND is_private = 0" : "";
  const privMM = isToken ? " AND mm.is_private = 0" : "";
  const offsetSec = -parseTz(c.req.query("tz")) * 60;
  // month = YYYY-MM：顺带返回该月按天聚合，供日历月视图使用
  const monthParam = c.req.query("month");
  const month = monthParam ? localRange(monthParam, "month", offsetSec) : null;
  if (monthParam && !month) return c.json({ error: "month 格式应为 YYYY-MM" }, 400);
  const since = Date.now() - 16 * 7 * 24 * 3600 * 1000;
  const statements = [
    c.env.DB.prepare(
      `SELECT COUNT(*) AS memos,
              (SELECT COUNT(DISTINCT t.tag) FROM memo_tags t JOIN memos mm ON mm.id = t.memo_id
                WHERE t.user_id = ?1 AND mm.archived_at IS NULL AND mm.deleted_at IS NULL${privMM}) AS tags,
              COUNT(DISTINCT date(created_at / 1000 + ?2, 'unixepoch')) AS days
         FROM memos WHERE user_id = ?1 AND archived_at IS NULL AND deleted_at IS NULL${priv}`,
    ).bind(userId, offsetSec),
    c.env.DB.prepare(
      `SELECT date(created_at / 1000 + ?2, 'unixepoch') AS day, COUNT(*) AS count
         FROM memos WHERE user_id = ?1 AND created_at >= ?3 AND archived_at IS NULL AND deleted_at IS NULL${priv} GROUP BY day`,
    ).bind(userId, offsetSec, since),
  ];
  if (month) {
    statements.push(
      c.env.DB.prepare(
        `SELECT date(created_at / 1000 + ?2, 'unixepoch') AS day, COUNT(*) AS count
           FROM memos WHERE user_id = ?1 AND created_at >= ?3 AND created_at < ?4
             AND archived_at IS NULL AND deleted_at IS NULL${priv} GROUP BY day ORDER BY day`,
      ).bind(userId, offsetSec, month.start, month.end),
    );
  }
  const [totals, days, monthDays] = await c.env.DB.batch(statements);
  return c.json({
    totals: totals.results[0],
    heatmap: days.results,
    ...(month ? { month: { key: month.key, days: monthDays?.results ?? [] } } : {}),
  });
});

/** 导出：format = md | json，按游标分批流式输出，避免大数据量在 Worker 内存中 OOM */
const EXPORT_BATCH = 200;

memos.get("/export", requireScope("export"), async (c) => {
  const { tag, format = "md", q, view: viewId } = c.req.query();
  const rawState = c.req.query("state");
  const exportState = rawState === "active" || rawState === "archived" ? rawState : "all";
  // 导出默认带上归档笔记（state=all 不含回收站）；隐私 memo 默认导出遮挡文本
  const raw = c.req.query("private") === "raw" && c.get("auth").kind === "session";
  const tz = parseTz(c.req.query("tz"));
  // 可以按保存视图导出；视图不存在时直接 404，避免悄悄导出全部笔记
  const saved = viewId ? await getView(c.env.DB, c.get("user").id, viewId) : null;
  if (viewId && !saved) return c.json({ error: "视图不存在" }, 404);
  const f = buildFilter(c.get("user").id, q, tag, {
    visibility: visibilityOf(c),
    state: exportState,
    tz,
    viewFilter: saved?.filter.root,
  });

  const counted = await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM memos m WHERE ${f.sql}`)
    .bind(...f.params)
    .first<{ n: number }>();
  const total = counted?.n ?? 0;
  const nowIso = new Date().toISOString();
  const stamp = nowIso.slice(0, 10);
  const base = `memos${tag ? "-" + tag.replace(/[\/\\]/g, "_") : ""}-${stamp}`;
  const isJson = format === "json";
  const db = c.env.DB;
  const enc = new TextEncoder();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      try {
        if (isJson) {
          const header =
            `{\n` +
            `  "exportedAt": ${JSON.stringify(nowIso)},\n` +
            `  "filter": ${JSON.stringify({ tag: tag || null, q: q || null, view: saved?.name ?? null })},\n` +
            `  "count": ${total},\n` +
            `  "memos": [\n`;
          controller.enqueue(enc.encode(header));
        } else {
          const head = [
            `# Memos 导出`,
            ``,
            `- 导出时间：${nowIso}`,
            `- 筛选标签：${tag ? "#" + tag : "全部"}`,
            `- 条数：${total}`,
            ``,
          ].join("\n");
          controller.enqueue(enc.encode(head));
        }

        let afterTs: number | null = null;
        let afterId: string | null = null;
        let written = 0;

        while (true) {
          const where =
            afterTs !== null && afterId !== null
              ? `(${f.sql}) AND (m.created_at > ? OR (m.created_at = ? AND m.id > ?))`
              : f.sql;
          const params =
            afterTs !== null && afterId !== null ? [...f.params, afterTs, afterTs, afterId, EXPORT_BATCH] : [...f.params, EXPORT_BATCH];
          const { results } = await db
            .prepare(`${SELECT_MEMO} WHERE ${where} ORDER BY m.created_at ASC, m.id ASC LIMIT ?`)
            .bind(...params)
            .all<MemoRow>();
          if (!results.length) break;

          const hydrated = await hydrateMemos(db, results, { raw });
          const chunks: string[] = [];
          for (const full of hydrated) {
            const { private: _p, ...m } = full;
            if (isJson) {
              const item = JSON.stringify(
                {
                  ...m,
                  createdAt: new Date(m.createdAt).toISOString(),
                  updatedAt: new Date(m.updatedAt).toISOString(),
                },
                null,
                2,
              );
              chunks.push((written > 0 ? ",\n" : "") + item);
            } else {
              const lines = [`---`, ``, `## ${new Date(m.createdAt).toISOString()}`, ``];
              lines.push(`id: ${m.id}`);
              if (m.updatedAt !== m.createdAt) lines.push(`updatedAt: ${new Date(m.updatedAt).toISOString()}`);
              if (m.source && m.source !== "web") lines.push(`source: ${m.source}`);
              if (m.visibility === "public") lines.push(`visibility: public`);
              if (m.pinnedAt) lines.push(`pinned: true`);
              if (m.archivedAt) lines.push(`archived: true`);
              if (m.tags.length) lines.push(`tags: ${m.tags.map((t) => "#" + t).join(" ")}`);
              lines.push(``, m.content, ``);
              if (m.attachments.length) {
                const attLines = m.attachments.map((a) => {
                  const kindLabel = a.kind === "voice" ? "语音" : "图片";
                  const desc = a.description ? `：${a.description}` : "";
                  return `- [${kindLabel}附件](/api/attachments/${a.id})${desc}`;
                });
                lines.push(...attLines, ``);
              }
              chunks.push(lines.join("\n"));
            }
            written += 1;
          }
          controller.enqueue(enc.encode(chunks.join(isJson ? "" : "\n") + (isJson ? "" : "\n")));

          const last = results[results.length - 1];
          afterTs = last.created_at;
          afterId = last.id;
          if (results.length < EXPORT_BATCH) break;
        }

        if (isJson) controller.enqueue(enc.encode("\n  ]\n}\n"));
        controller.close();
      } catch (err) {
        controller.error(err);
      }
    },
  });

  return new Response(stream, {
    status: 200,
    headers: {
      "Content-Type": isJson ? "application/json; charset=utf-8" : "text/markdown; charset=utf-8",
      "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(base + (isJson ? ".json" : ".md"))}`,
    },
  });
});
