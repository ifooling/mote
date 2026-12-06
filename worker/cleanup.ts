// 回收站清理：超过 30 天的软删除 memo 彻底删除（D1 行 + R2 文件 + 向量）。
// 由 cron（每 15 分钟）触发，按块批量删除，避免逐条 N+1 往返。
import type { Env } from "./env";

/** 回收站保留期；与前端「保留 30 天」的提示保持一致 */
export const TRASH_RETENTION_MS = 30 * 86400_000;
const BATCH = 100;
const SQL_CHUNK = 80;
/** R2 单次 delete 的 key 上限 */
const R2_DELETE_BATCH = 1000;

export async function purgeExpiredTrash(env: Env) {
  const cutoff = Date.now() - TRASH_RETENTION_MS;
  const { results } = await env.DB.prepare(
    "SELECT id FROM memos WHERE deleted_at IS NOT NULL AND deleted_at <= ? ORDER BY deleted_at LIMIT ?",
  )
    .bind(cutoff, BATCH)
    .all<{ id: string }>();
  if (!results.length) return { purged: 0 };

  const ids = results.map((r) => r.id);
  const files: string[] = [];
  const purged: string[] = [];

  for (let i = 0; i < ids.length; i += SQL_CHUNK) {
    const slice = ids.slice(i, i + SQL_CHUNK);
    const ph = slice.map(() => "?").join(",");
    try {
      const { results: attRows } = await env.DB.prepare(
        `SELECT r2_key, playback_key FROM attachments WHERE memo_id IN (${ph})`,
      )
        .bind(...slice)
        .all<{ r2_key: string | null; playback_key: string | null }>();
      for (const f of attRows) {
        if (f.r2_key) files.push(f.r2_key);
        if (f.playback_key) files.push(f.playback_key);
      }
      await env.DB.batch([
        env.DB.prepare(`DELETE FROM memo_tags WHERE memo_id IN (${ph})`).bind(...slice),
        env.DB.prepare(`DELETE FROM memos_fts WHERE memo_id IN (${ph})`).bind(...slice),
        env.DB.prepare(
          `DELETE FROM share_unlocks WHERE share_id IN (SELECT id FROM memo_shares WHERE memo_id IN (${ph}))`,
        ).bind(...slice),
        env.DB.prepare(`DELETE FROM memo_shares WHERE memo_id IN (${ph})`).bind(...slice),
        env.DB.prepare(`DELETE FROM attachments WHERE memo_id IN (${ph})`).bind(...slice),
        env.DB.prepare(`DELETE FROM memos WHERE deleted_at IS NOT NULL AND id IN (${ph})`).bind(...slice),
      ]);
      purged.push(...slice);
    } catch (e) {
      console.error("trash purge chunk failed", e);
    }
  }

  // DB 行先删，文件删除失败最多留下孤儿对象，不会出现「有记录没文件」的坏卡片
  const media = env.MEDIA;
  if (files.length && media) {
    for (let i = 0; i < files.length; i += R2_DELETE_BATCH) {
      await media.delete(files.slice(i, i + R2_DELETE_BATCH)).catch((e) =>
        console.error("trash purge: R2 delete failed", e),
      );
    }
  }
  if (purged.length) {
    await env.VECTORS.deleteByIds(purged).catch((e) => console.error("trash purge: vector delete failed", e));
  }
  return { purged: purged.length };
}
