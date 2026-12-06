// 存量 memo 分批补算：向量（也用于「重建索引」）+ 计算属性（props）。
// 每批一个 step，失败自动重试。
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from "cloudflare:workers";
import type { Env } from "./env";
import { indexMemos } from "./search";
import { computeMemoProps } from "../shared/props";

const BATCH = 50;
const MAX_BATCHES = 400; // 上限 2 万条，防止异常时无限循环

export class IndexWorkflow extends WorkflowEntrypoint<Env, { userId: string }> {
  async run(event: Readonly<WorkflowEvent<{ userId: string }>>, step: WorkflowStep) {
    const { userId } = event.payload;
    let indexed = 0;
    let props = 0;
    let failedVectors = 0;
    let vecCursorAt = -1;
    let vecCursorId = "";

    for (let i = 0; i < MAX_BATCHES; i++) {
      const n = await step.do(
        `batch ${i}`,
        { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" },
        async () => {
          // 属性要覆盖隐私 memo（网页会话仍按属性筛选），所以不按 is_private 过滤
          const { results: needProps } = await this.env.DB.prepare(
            `SELECT id, content FROM memos
              WHERE user_id = ? AND props IS NULL AND deleted_at IS NULL
              ORDER BY created_at, id LIMIT ?`,
          )
            .bind(userId, BATCH)
            .all<{ id: string; content: string }>();
          if (needProps.length) {
            await this.env.DB.batch(
              needProps.map((r) =>
                this.env.DB.prepare(
                  "UPDATE memos SET props = ? WHERE id = ? AND user_id = ? AND props IS NULL",
                ).bind(JSON.stringify(computeMemoProps(r.content)), r.id, userId),
              ),
            );
          }

          // 按 (created_at, id) 游标向后推进：即使个别毒丸 memo 失败也不阻塞该用户后续笔记补算
          const { results: needVectors } = await this.env.DB.prepare(
            `SELECT id, user_id, content, created_at FROM memos
              WHERE user_id = ? AND vector_hash IS NULL AND is_private = 0 AND archived_at IS NULL AND deleted_at IS NULL
                AND (created_at > ? OR (created_at = ? AND id > ?))
              ORDER BY created_at, id LIMIT ?`,
          )
            .bind(userId, vecCursorAt, vecCursorAt, vecCursorId, BATCH)
            .all<{ id: string; user_id: string; content: string; created_at: number }>();

          let vecOk = 0;
          let vecFail = 0;
          if (needVectors.length) {
            try {
              await indexMemos(this.env, needVectors);
              vecOk = needVectors.length;
            } catch (batchErr) {
              if (needVectors.length === 1) {
                vecFail = 1;
                console.error("index workflow poison memo skipped", needVectors[0].id, batchErr);
              } else {
                // 整批失败时降级逐条隔离，确保正常 memo 全部完成索引，仅跳过真正异常的条目
                for (const row of needVectors) {
                  try {
                    await indexMemos(this.env, [row]);
                    vecOk += 1;
                  } catch (rowErr) {
                    vecFail += 1;
                    console.error("index workflow poison memo skipped", row.id, rowErr);
                  }
                }
              }
            }
          }
          const lastVec = needVectors[needVectors.length - 1];
          return {
            props: needProps.length,
            vectors: needVectors.length,
            vecOk,
            vecFail,
            nextAt: lastVec?.created_at ?? vecCursorAt,
            nextId: lastVec?.id ?? vecCursorId,
          };
        },
      );
      props += n.props;
      indexed += n.vecOk;
      failedVectors += n.vecFail;
      vecCursorAt = n.nextAt;
      vecCursorId = n.nextId;
      if (n.props < BATCH && n.vectors < BATCH) break;
    }
    return { indexed, props, failedVectors };
  }
}
