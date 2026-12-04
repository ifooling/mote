-- 性能复合索引：附件库分页、按更新时间排序、洞察计划查询、过期表清理及向量/属性补算局部索引
CREATE INDEX IF NOT EXISTS idx_attachments_user_created
  ON attachments(user_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_memos_user_updated
  ON memos(user_id, updated_at DESC)
  WHERE deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_insights_plan_status
  ON insights(plan_id, status, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_share_unlocks_expires
  ON share_unlocks(expires_at);

CREATE INDEX IF NOT EXISTS idx_share_attempts_first
  ON share_attempts(first_at);

CREATE INDEX IF NOT EXISTS idx_memo_shares_revoked
  ON memo_shares(revoked_at)
  WHERE revoked_at IS NOT NULL;

CREATE INDEX IF NOT EXISTS idx_memos_backfill_vec
  ON memos(updated_at)
  WHERE deleted_at IS NULL AND archived_at IS NULL AND is_private = 0 AND vector_hash IS NULL;

CREATE INDEX IF NOT EXISTS idx_memos_backfill_props
  ON memos(updated_at)
  WHERE deleted_at IS NULL AND props IS NULL;
