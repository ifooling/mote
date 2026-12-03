# mote

flomo 复刻，跑在 Cloudflare Workers + D1 上。用法和部署见 README.md。


## 约定

- 回答使用中文。
- 改表结构：在 `migrations/` 新增编号递增的 SQL 文件，不改旧文件；本地 `npm run db:migrate:local`，线上 `npm run db:migrate:remote`。
- 提交前跑 `npm run typecheck`。
- 仓库是 public：不要提交任何密钥（`SETUP_TOKEN`、API key 等用 `wrangler secret put`）。
