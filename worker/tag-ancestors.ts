// 历史数据补祖先标签：把 #a/b/c 补成 a、a/b。
//
// 新写入由 memo-service 的 tagStatements 直接展开；这里只处理升级前的存量。
// 执行一次即可（module 级缓存），用 INSERT OR IGNORE 保证多 isolate 并发也安全。
const ROWS_PER_PAGE = 200;
const INSERTS_PER_BATCH = 80;
const MARKER = "tag_ancestors_v1";

let done: Promise<void> | null = null;

async function scan(db: D1Database): Promise<void> {
  // 兜底确保维护表存在：兼容本地旧库或 d1_migrations 记录与表状态不一致的情况
  await db
    .prepare(
      `CREATE TABLE IF NOT EXISTS app_maintenance (
        key TEXT PRIMARY KEY,
        done_at INTEGER NOT NULL
      )`,
    )
    .run();

  // 完成后写标记，之后的冷启动只查一行，不再全表扫描
  const marker = await db
    .prepare("SELECT done_at FROM app_maintenance WHERE key = ?")
    .bind(MARKER)
    .first<{ done_at: number }>();
  if (marker) return;

  // 没有带 / 的标签时直接跳过
  const hasNested = await db
    .prepare("SELECT 1 AS ok FROM memo_tags WHERE instr(tag, '/') > 0 LIMIT 1")
    .first<{ ok: number }>();
  if (!hasNested) {
    await markDone(db);
    return;
  }

  let cursor = 0;
  for (;;) {
    const { results } = await db
      .prepare(
        `SELECT rowid AS rid, memo_id, user_id, tag FROM memo_tags
          WHERE rowid > ? AND instr(tag, '/') > 0
          ORDER BY rowid LIMIT ?`,
      )
      .bind(cursor, ROWS_PER_PAGE)
      .all<{ rid: number; memo_id: string; user_id: string; tag: string }>();
    if (!results.length) {
      await markDone(db);
      return;
    }
    cursor = results[results.length - 1].rid;

    let pending: D1PreparedStatement[] = [];
    const flush = async () => {
      if (!pending.length) return;
      await db.batch(pending);
      pending = [];
    };
    for (const row of results) {
      const parts = row.tag.split("/").filter(Boolean);
      // 只补祖先；完整 tag 已经存在
      for (let i = 1; i < parts.length; i++) {
        pending.push(
          db
            .prepare("INSERT OR IGNORE INTO memo_tags (memo_id, user_id, tag) VALUES (?, ?, ?)")
            .bind(row.memo_id, row.user_id, parts.slice(0, i).join("/")),
        );
        if (pending.length >= INSERTS_PER_BATCH) await flush();
      }
    }
    await flush();
  }
}

async function markDone(db: D1Database): Promise<void> {
  await db
    .prepare("INSERT INTO app_maintenance (key, done_at) VALUES (?, ?) ON CONFLICT(key) DO NOTHING")
    .bind(MARKER, Date.now())
    .run();
}

/** 每个 isolate 只试一次；失败只记日志，下一次冷启动会重试 */
export function ensureTagAncestors(db: D1Database): Promise<void> {
  if (!done) {
    done = scan(db).catch((e) => {
      console.error("tag ancestor backfill failed", e);
      done = null;
    });
  }
  return done;
}
