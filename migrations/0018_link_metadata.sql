-- 链接预览元数据缓存（仿 memos 的 GetLinkMetadata / BatchGetLinkMetadata）：
-- 正文出现 URL 时抓取网页 OG（title / description / image）并缓存于此，
-- 失败也按较短 TTL 缓存（status = 'failed'），避免反复请求失效或超时站点。
CREATE TABLE IF NOT EXISTS link_metadata (
  url TEXT PRIMARY KEY,
  status TEXT NOT NULL,         -- ok | failed
  title TEXT,
  description TEXT,
  image TEXT,
  site_name TEXT,
  favicon TEXT,
  fetched_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_link_metadata_expires ON link_metadata(expires_at);
