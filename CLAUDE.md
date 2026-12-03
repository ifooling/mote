# mote

flomo 复刻，跑在 Cloudflare Workers + D1 上。用法和部署见 README.md。


## 约定

- 回答使用中文。
- 改表结构：在 `migrations/` 新增编号递增的 SQL 文件，不改旧文件；本地 `npm run db:migrate:local`，线上 `npm run db:migrate:remote`。
- 部署资源：`wrangler.jsonc` 只写资源名（`database_name` / `bucket_name` / `index_name`），不写 id；部署时 wrangler 按名字复用同名资源，找不到才新建。`npm run provision` 补自动开通覆盖不到的 Vectorize 索引；改资源名只改 `wrangler.jsonc`。
- 提交前跑 `npm run typecheck`。
- 仓库是 public：不要提交任何密钥（`SETUP_TOKEN`、API key 等用 `wrangler secret put`）。
