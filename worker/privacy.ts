// 手动隐私笔记的本地遮挡与生效逻辑（不调用 AI 模型）。
import type { Env } from "./env";
import { ftsStatements } from "./search";

const MASK = "••••";
/** 像密钥的串：同时含字母和数字、8 位以上 */
const SECRETY = /(?=\S*[A-Za-z])(?=\S*\d)[\w!@#$%^&*/+\-=.]{8,}/;
/** 像纯数字敏感值的串：连续 6 位及以上数字（如银行卡号、PIN、验证码、身份证片段） */
const LONG_DIGITS = /\d{6,}/;
/** Markdown 标题行（用户通过「添加标题」或手写标题，用于检索提示） */
const HEADING_LINE = /^\s*#{1,6}\s+\S/;
/** 仅由 #标签 组成的行（不含空格外的其他正文） */
const TAGS_ONLY_LINE = /^\s*(?:#[^\s#]+(?:\s+#[^\s#]+)*)\s*$/;
/** 编辑器插入正文的图片行（alt 固定为「图片」，地址是本服务的附件）：保留原文，隐私 memo 里也能看图 */
const INLINE_IMAGE_LINE = /^\s*!\[图片\]\(\/api\/attachments\/[0-9a-f-]{36}\)\s*$/i;

/** 遮挡一行：保留第一个分隔符及之前的标签（标签本身不像密钥且不长），其余换成 •••• */
export function maskLine(line: string): string {
  const m = line.match(/^(\s*[-*+]?\s*)([^：:=]{1,24}?)\s*([：:=])/);
  if (m && !SECRETY.test(m[2])) return `${m[1]}${m[2]}${m[3]} ${MASK}`;
  const indent = line.match(/^\s*[-*+]?\s*/)?.[0] ?? "";
  return indent + MASK;
}

/**
 * 本地逐行遮挡隐私正文：
 * - 空行原样保留；
 * - 不含密钥串、长数字串与赋值分隔符的 Markdown 标题行和纯 #标签 行保留原文，方便检索；
 * - 其余行调用 maskLine 遮挡（保留 `标签: ` 前缀，值替换为 `••••`）。
 */
export function maskPrivate(content: string): string {
  return content
    .split("\n")
    .map((line) => {
      if (!line.trim()) return line;
      if (INLINE_IMAGE_LINE.test(line)) return line;
      if (
        (HEADING_LINE.test(line) || TAGS_ONLY_LINE.test(line)) &&
        !SECRETY.test(line) &&
        !LONG_DIGITS.test(line) &&
        !/[：:=]/.test(line)
      ) {
        return line;
      }
      return maskLine(line);
    })
    .join("\n");
}

/** 隐私 memo：在同一个 D1 事务内原子写入隐私标记/遮挡正文、替换为遮挡 FTS、下线公开并撤回全部分享，再异步删除向量 */
export async function applyPrivate(env: Env, memoId: string, userId: string, masked: string) {
  const now = Date.now();
  await env.DB.batch([
    env.DB.prepare(
      "UPDATE memos SET is_private = 1, masked_content = ?, vector_hash = NULL, visibility = 'private' WHERE id = ? AND user_id = ? AND deleted_at IS NULL",
    ).bind(masked, memoId, userId),
    ...ftsStatements(env.DB, memoId, userId, masked),
    env.DB.prepare(
      "UPDATE memo_shares SET revoked_at = ? WHERE memo_id = ? AND user_id = ? AND revoked_at IS NULL",
    ).bind(now, memoId, userId),
    env.DB.prepare(
      "DELETE FROM share_unlocks WHERE share_id IN (SELECT id FROM memo_shares WHERE memo_id = ? AND user_id = ?)",
    ).bind(memoId, userId),
  ]);
  await env.VECTORS.deleteByIds([memoId]).catch((e) => console.error("vector delete failed", memoId, e));
}
