-- P1 性能局部复合索引：活跃时间线、公开时间线、活跃按更新时间排序
CREATE INDEX IF NOT EXISTS idx_memos_user_active_created
  ON memos(user_id, created_at DESC, id DESC)
  WHERE archived_at IS NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_memos_public_active
  ON memos(visibility, created_at DESC, id DESC)
  WHERE visibility = 'public' AND is_private = 0 AND archived_at IS NULL AND deleted_at IS NULL;

CREATE INDEX IF NOT EXISTS idx_memos_user_active_updated
  ON memos(user_id, updated_at DESC, id DESC)
  WHERE archived_at IS NULL AND deleted_at IS NULL;
