-- 归档 + 回收站（仿 memos）：用两个时间戳表示状态，NULL = 不在该状态。
--   archived_at 非空：已归档，不进主时间线、搜索、公开页和洞察材料
--   deleted_at  非空：已进回收站（软删除），30 天后由定时任务彻底清除（含 R2 文件）
ALTER TABLE memos ADD COLUMN archived_at INTEGER;
ALTER TABLE memos ADD COLUMN deleted_at INTEGER;

-- 归档列表：按创建时间倒序翻页
CREATE INDEX idx_memos_user_archived ON memos(user_id, created_at DESC)
  WHERE archived_at IS NOT NULL AND deleted_at IS NULL;
-- 回收站列表：按进入回收站的时间倒序翻页
CREATE INDEX idx_memos_user_trash ON memos(user_id, deleted_at DESC)
  WHERE deleted_at IS NOT NULL;
-- cron 全局扫描过期回收站条目
CREATE INDEX idx_memos_trash_deleted ON memos(deleted_at)
  WHERE deleted_at IS NOT NULL;
