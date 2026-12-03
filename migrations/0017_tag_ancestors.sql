-- 标签祖先物化（仿 memos 的 implied ancestors）：写入 #a/b/c 时同时存 a、a/b。
-- 新写入由 memo-service 的 tagStatements 直接展开；存量数据由运行时一次性回填
-- （worker/tag-ancestors.ts），因为纯 SQL 无法可靠地取「最后一段之前的前缀」。

-- 一次性维护任务的完成标记；也方便以后加别的回填
CREATE TABLE IF NOT EXISTS app_maintenance (
  key TEXT PRIMARY KEY,
  done_at INTEGER NOT NULL
);
