-- 计算属性 + 保存视图（仿 memos 的 properties / memo views）

-- 写入时用 shared/props.ts 算好的结构化属性（JSON）：
--   title, has_link, has_code, has_task_list, has_incomplete_tasks, has_inline_image
-- NULL = 还没算（存量数据由 IndexWorkflow 分批补算）。
ALTER TABLE memos ADD COLUMN props TEXT;
-- 补算扫描只看还没算过的行
CREATE INDEX idx_memos_props_missing ON memos(user_id) WHERE props IS NULL;

-- 保存视图：filter_json 是版本化筛选 AST（见 shared/filter.ts），sort 是默认列表顺序
CREATE TABLE memo_views (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  filter_json TEXT NOT NULL DEFAULT '{}',
  sort TEXT NOT NULL DEFAULT 'newest',       -- newest | oldest | updated | relevance
  position INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX idx_memo_views_user_position ON memo_views(user_id, position);
