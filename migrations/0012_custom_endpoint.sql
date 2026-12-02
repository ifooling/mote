-- 自定义 OpenAI 兼容端点（洞察生成用）：
--   custom_endpoint  存 JSON，如 {"baseUrl":"https://api.deepseek.com/v1","model":"deepseek-chat"}
--   custom_key_enc   单独一列，AES-GCM 加密（ENCRYPTION_KEY），密钥不进明文 JSON
ALTER TABLE user_settings ADD COLUMN custom_endpoint TEXT;
ALTER TABLE user_settings ADD COLUMN custom_key_enc TEXT;
