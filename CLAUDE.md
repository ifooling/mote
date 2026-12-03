# mote

flomo 复刻，跑在 Cloudflare Workers + D1 上。用法和部署见 README.md。


## 约定

- 回答使用中文。
- 改表结构：在 `migrations/` 新增编号递增的 SQL 文件，不改旧文件；本地 `npm run db:migrate:local`，线上 `npm run db:migrate:remote`。
- 部署资源：`npm run provision` 创建 D1 / R2 / Vectorize 并把真实 `database_id` 回写进 `wrangler.jsonc`；不要手写 id，改资源名只改 `wrangler.jsonc`。
- 提交前跑 `npm run typecheck`。
- 仓库是 public：不要提交任何密钥（`SETUP_TOKEN`、API key 等用 `wrangler secret put`）。
