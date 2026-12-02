-- 网页上传图片的自动描述开关（用 vision 模型生成，会消耗 AI 用量，所以默认关）。
-- 只影响网页新上传的图片；微信收到的图片一直在生成描述。
ALTER TABLE user_settings ADD COLUMN describe_uploads INTEGER NOT NULL DEFAULT 0;
