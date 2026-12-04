// 回收站清理：超过 30 天的软删除 memo 彻底删除（D1 行 + R2 文件 + 向量）。
// 由 cron（每 15 分钟）触发，单次处理一批，避免一次定时任务里删太多对象。
import type { Env } from "./env";
import { purgeMemo } from "./memo-service";

/** 回收站保留期；与前端「保留 30 天」的提示保持一致 */
export const TRASH_RETENTION_MS = 30 * 86400_000;
const BATCH = 100;
/** R2 单次 delete 的 key 上限 */
const R2_DELETE_BATCH = 1000;

export async function purgeExpiredTrash(env: Env) {
  const cutoff = Date.now() - TRASH_RETENTION_MS;
  const { results } = await env.DB.prepare(
    "SELECT id, user_id FROM memos WHERE deleted_at IS NOT NULL AND deleted_at <= ? ORDER BY deleted_at LIMIT ?",
  )
    .bind(cutoff, BATCH)
    .all<{ id: string; user_id: string }>();
  if (!results.length) return { purged: 0 };

  const files: string[] = [];
  const purged: string[] = [];
  for (const row of results) {
    try {
      // purgeMemo 会删掉标签、全文索引、分享记录和附件行，并返回 R2 key
      const { files: f } = await purgeMemo(env.DB, row.user_id, row.id);
      files.push(...f);
      purged.push(row.id);
    } catch (e) {
      console.error("trash purge failed", row.id, e);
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
