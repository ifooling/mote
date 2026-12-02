-- 置顶：NULL = 未置顶，否则为置顶时间（多条置顶之间按这个时间倒序排列）
--
-- 只有「全部笔记」这条默认时间线会把置顶条目提到最前；标签、视图、搜索结果里
-- 置顶条目仍按正常顺序出现，只多一个图钉角标。
ALTER TABLE memos ADD COLUMN pinned_at INTEGER;

-- 只索引已置顶的行：首屏那一小撮置顶查询走这个索引，未置顶的 memo 不占体积
CREATE INDEX idx_memos_pinned ON memos(user_id, pinned_at DESC) WHERE pinned_at IS NOT NULL;
