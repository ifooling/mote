-- 移除 AI 视图判定（Clef）：删除 memo_labels 表及 memos.judged_rev 列，重建公开索引。
-- 保留 memos.is_private 与 memos.masked_content，用于手动标记隐私与本地遮挡。

DROP INDEX IF EXISTS idx_memo_labels_user_label;
DROP TABLE IF EXISTS memo_labels;

DROP INDEX IF EXISTS idx_memos_user_judged;
DROP INDEX IF EXISTS idx_memos_public;
ALTER TABLE memos DROP COLUMN judged_rev;
CREATE INDEX idx_memos_public ON memos(visibility, is_private, created_at DESC);
