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
    for (let i = 0; i < MAX_BATCHES; i++) {
      const n = await step.do(
        `batch ${i}`,
        { retries: { limit: 3, delay: "10 seconds", backoff: "exponential" }, timeout: "5 minutes" },
        async () => {
          // 属性要覆盖隐私 memo（网页会话仍按属性筛选），所以不按 is_private 过滤
          const { results: needProps } = await this.env.DB.prepare(
            `SELECT id, content FROM memos
              WHERE user_id = ? AND props IS NULL AND deleted_at IS NULL
              ORDER BY created_at LIMIT ?`,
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

          const { results: needVectors } = await this.env.DB.prepare(
            `SELECT id, user_id, content, created_at FROM memos
              WHERE user_id = ? AND vector_hash IS NULL AND is_private = 0 AND archived_at IS NULL AND deleted_at IS NULL
              ORDER BY created_at LIMIT ?`,
          )
            .bind(userId, BATCH)
            .all<{ id: string; user_id: string; content: string; created_at: number }>();
          await indexMemos(this.env, needVectors);
          return { props: needProps.length, vectors: needVectors.length };
        },
      );
      props += n.props;
      indexed += n.vectors;
      if (n.props < BATCH && n.vectors < BATCH) break;
    }
    return { indexed, props };
  }
}
