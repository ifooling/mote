-- v0.5.1：新建笔记的默认可见性（用户级偏好，仿 memos 的 Default memo visibility）
--
-- 只影响网页与 CLI 新建的 memo；MCP、微信、洞察另存保持 private。
-- 已有的 user_settings 行按默认值补成 private；还没有设置行的用户读时兜底 private。
ALTER TABLE user_settings ADD COLUMN default_visibility TEXT NOT NULL DEFAULT 'private';
