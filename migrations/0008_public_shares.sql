-- v0.5：公开笔记与分享链接

-- memo 是否公开；private | public（保留 protected 的扩展空间，不加 CHECK）
ALTER TABLE memos ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private';
CREATE INDEX idx_memos_public ON memos(visibility, is_private, judged_rev, created_at DESC);

-- 单条分享链接。token 保存明文，便于分享管理页再次复制；
-- 密码只存 PBKDF2 哈希。
CREATE TABLE memo_shares (
  id TEXT PRIMARY KEY,
  memo_id TEXT NOT NULL REFERENCES memos(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token TEXT NOT NULL UNIQUE,
  password_hash TEXT,
  expires_at INTEGER,
  created_at INTEGER NOT NULL,
  last_viewed_at INTEGER,
  view_count INTEGER NOT NULL DEFAULT 0,
  revoked_at INTEGER
);
CREATE INDEX idx_memo_shares_user ON memo_shares(user_id, created_at DESC);
CREATE INDEX idx_memo_shares_memo ON memo_shares(memo_id);

-- 密码分享解锁后的访客会话（只存 SHA-256）
CREATE TABLE share_unlocks (
  id_hash TEXT PRIMARY KEY,
  share_id TEXT NOT NULL REFERENCES memo_shares(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX idx_share_unlocks_share ON share_unlocks(share_id);

-- 密码尝试限速：key = sha256(share_id + ip)
CREATE TABLE share_attempts (
  key TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0,
  first_at INTEGER NOT NULL,
  locked_until INTEGER
);

-- 实例级公开主页设置（单行）
CREATE TABLE site_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  public_enabled INTEGER NOT NULL DEFAULT 0,
  public_title TEXT,
  public_description TEXT,
  updated_at INTEGER NOT NULL
);
INSERT OR IGNORE INTO site_settings (id, public_enabled, updated_at) VALUES (1, 0, 0);
