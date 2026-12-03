# 部署到 Cloudflare

mote 全部跑在 Cloudflare 上：Workers 跑应用，D1 存数据，R2 存媒体，Vectorize 做语义检索，
Workflows 做后台任务，Durable Object 承载微信长轮询。这份文档讲清楚**要建哪些资源、怎么部署、
每个变量/密钥是干什么的、取什么值、缺了会怎样**。

- 只想最快跑起来 → 看「[快速开始](#快速开始)」
- 想知道每个变量的含义 → 看「[运行时变量与密钥](#运行时变量与密钥)」
- 部署报错 → 看「[常见问题](#常见问题)」

相关文件：

| 文件 | 作用 |
| --- | --- |
| `wrangler.jsonc` | 真实配置，只声明绑定（不含任何 id、不含密钥） |
| `wrangler.jsonc.demo` | 同一份配置的带注释模板，末尾附变量清单 |
| `.dev.vars.example` | 本地开发的变量模板，线上对应控制台的 Variables and Secrets |
| `scripts/provision-cloudflare.mjs` | `npm run provision`：按名字核对 D1 / R2，补建 Vectorize 索引 |
| `scripts/preflight.mjs` | `npm run deploy` 的第一步：检查绑定名与线上待应用迁移 |

---

## 快速开始

### 前置条件

- Cloudflare 账号（免费套餐即可，额度见[配额速查](#配额速查)）
- Node.js 20+ 与 npm
- 本机部署需要 `npx wrangler login`

### 方式一：一键部署（Deploy to Cloudflare 按钮）

仓库顶部的按钮会把代码复制到你自己的 GitHub 账号，创建 D1 / R2 / Workflows / Durable Object，
然后用 Workers Builds 构建并部署。Vectorize **不能由 Cloudflare 自动开通**，按钮的绑定页会要求填：

| 字段 | 值 |
| --- | --- |
| 索引名 | 任意（默认 `mote-memos`） |
| 维度 | `1024`（`bge-m3` 的输出维度，**建好后不能改**） |
| 指标 | `cosine`（代码把返回的 score 当 0–1 相似度用，只有余弦满足） |

设置页还会按 `package.json` 的 `cloudflare.bindings` 和 `.dev.vars.example` 逐项要 secret，
其中只有 `ENCRYPTION_KEY` 必填（`openssl rand -base64 32` 生成）。

### 方式二：Workers Builds（Git 集成，push 即部署）

1. Cloudflare 控制台 → Workers & Pages → Create → Continue with GitHub，选你的仓库。
2. 部署命令填 `npm run deploy`（内部已包含 `vite build`，构建命令留默认即可）。
3. 部署完成后按「[首次访问](#首次访问与初始化)」创建管理员，再到 Variables and Secrets 补变量。

不需要任何构建变量：`wrangler.jsonc` 里没有资源 id，部署时 wrangler 会先继承已部署 Worker 上的
同名绑定，其次按 `database_name` / `bucket_name` 在账号里找同名资源，都没有才新建。id 只会留在
Cloudflare 一侧，仓库里永远没有它，所以 fork 同步（Sync fork）不会冲突。

### 方式三：本地 CLI

```bash
npm install
npx wrangler login

npm run provision        # 可选：核对 D1 / R2，创建 Vectorize 索引（含 userId metadata 索引）
npm run provision -- --dry-run   # 只打印计划，不写任何东西

npx wrangler secret put ENCRYPTION_KEY     # 必填，见下文
npx wrangler secret put SETUP_TOKEN        # 可选，防止别人抢先注册管理员

npm run deploy           # preflight → vite build → wrangler deploy
```

`npm run deploy` 的 preflight 会拦住两种情况：D1 绑定缺 `database_name`、线上还有未应用的迁移。
Workers Builds 里会自动跳过后一项（新库的迁移由 Worker 在首次请求时自己应用）。

> 小提示：本地首次部署如果顺手新建了 D1，wrangler 会把新库 id 写回 `wrangler.jsonc`。仓库里不需要它，
> 用 `git checkout -- wrangler.jsonc` 撤销即可（preflight 也会提示一句）。

---

## Cloudflare 资源清单

| 资源 | 绑定名 | 默认名字 | 必须 | 谁创建 | 说明 |
| --- | --- | --- | --- | --- | --- |
| D1 | `DB` | `mote-db` | 是 | `wrangler deploy` 自动开通 / 按名复用，或 `wrangler d1 create` | 主数据库，所有 memo、用户、设置 |
| R2 | `MEDIA` | `mote-media` | 否 | 自动开通 / 按名复用 | 微信图片与语音原文件、网页图片附件；不绑定则上传图片报「没有绑定 R2 存储」 |
| Vectorize | `VECTORS` | `mote-memos` | 语义检索需要 | **不能自动开通**：`npm run provision` 或手动 | 1024 维 / cosine；`metadata.userId` 需建 string 过滤索引 |
| Workflow | `INDEX_WORKFLOW` | `mote-index` | 是 | `wrangler deploy` | 分批补算 / 重建向量 |
| Workflow | `INSIGHT_WORKFLOW` | `mote-insight` | 是 | `wrangler deploy` | 洞察生成流水线 |
| Durable Object | `WECHAT` | — | 是 | `wrangler deploy`（`migrations` tag `v1`） | 每个微信绑定一个实例，用 alarm 长轮询 |
| Workers AI | `AI` | — | 是 | 绑定即用 | `bge-m3` 向量、Qwen3.8 图片描述、洞察模型 |
| Cron | — | `*/15 * * * *` | — | `wrangler deploy` | 启动到期洞察计划、补算缺失向量 |
| 静态资源 | `ASSETS` | — | 是 | `wrangler deploy` | 前端 SPA；`/api/*` 与 `/mcp` 走 Worker |

手动创建 Vectorize 的命令（等价于 `npm run provision` 做的事）：

```bash
npx wrangler vectorize create mote-memos --dimensions=1024 --metric=cosine
npx wrangler vectorize create-metadata-index mote-memos --propertyName=userId --type=string
```

改名注意事项：

- 资源名只写在 `wrangler.jsonc` 里；改名后新资源会被重新按名字匹配（旧资源不会自动迁移数据）。
- `package.json` 的 `db:migrate:local` / `db:migrate:remote` 里写死了 `mote-db`，改库名时一起改。
- Worker 名（`name`）变了等于换一个服务：域名、Durable Object、Workflows 都是新的，旧数据和微信绑定不会跟过来。

---

## 运行时变量与密钥

配置位置：Cloudflare 控制台 → Worker → **Settings → Variables and Secrets**。

- **Secret**（加密存储）：`ENCRYPTION_KEY`、`SETUP_TOKEN`、`CF_ACCOUNT_ID`、`CF_ANALYTICS_TOKEN`、`AI_PLAN`
- **Plain text / Variable**：`AI_GATEWAY_ID`、`IMAGE_DESCRIPTION_ENABLED`

`wrangler.jsonc` 里设了 `keep_vars: true`：控制台里加过、配置文件里没有的变量，`wrangler deploy`
不会把它们清掉。反过来，本项目的约定是**不往 `wrangler.jsonc` 写 `vars`**，统一放控制台，避免部署时被覆盖。

总表：

| 名称 | 类型 | 必填 | 取值 / 可选值 | 默认 | 缺了会怎样 |
| --- | --- | --- | --- | --- | --- |
| `ENCRYPTION_KEY` | Secret | **必填** | `openssl rand -base64 32` 的输出（base64 编码的 32 字节） | 无 | 无法保存或读取 Claude API key、自定义端点 key、微信 bot token |
| `SETUP_TOKEN` | Secret | 可选 | 任意非空字符串 | 空（不校验） | 任何能访问到站点的人都能抢先注册管理员 |
| `CF_ACCOUNT_ID` | Secret | 可选 | 32 位十六进制账户 ID | 空 | 不显示 AI 用量圆环 |
| `CF_ANALYTICS_TOKEN` | Secret | 可选 | API Token，权限 **Account Analytics: Read** | 空 | 不显示 AI 用量圆环 |
| `AI_PLAN` | Secret | 可选 | `paid`；其他值或留空按 `free` | `free` | 无功能影响，只是用量卡片文案 |
| `AI_GATEWAY_ID` | Variable | 可选 | AI Gateway 名称，如 `default` | 空（直连） | 直连 Anthropic，不经 Gateway |
| `IMAGE_DESCRIPTION_ENABLED` | Variable | 可选 | 关闭：`0` / `false` / `off` / `no`；其他值或留空＝开启 | 开启 | 图片只存原图，内容不参与搜索 |

### ENCRYPTION_KEY（必填）

**作用**：AES-GCM 的密钥，用来加密存在 D1 里的第三方凭据——Claude API key、自定义 OpenAI 兼容端点的
key、微信 bot token（`worker/lib/secret-box.ts`，存库格式 `v1.<iv>.<密文>`）。

**取值**：必须是 base64 编码的 32 字节随机串。

```bash
openssl rand -base64 32          # 44 字符，末尾带 =
npx wrangler secret put ENCRYPTION_KEY
```

**可选值**：没有「模式」可调，只有换与不换。填 hex、base64url（把 `+`/`/` 换成 `-`/`_`）、
或者长度不是 32 字节的串，会在解码（`atob`）或 `crypto.subtle.importKey` 处失败，
表现为「保存 API key 报错」。

**注意**：

- 换密钥等于把已存的密文全部作废：旧值解不开，需要在设置页重新填 Claude key / 端点 key、重新扫码绑定微信。
  想换就把这几项准备好一次性重配。
- 忘了密钥无法找回（库里只有密文），只能走上面这套重配流程。
- 同一个值要在本地 `.dev.vars` 里也放一份，否则本地保存的 key 和服务端密文不通用。

### SETUP_TOKEN（可选）

**作用**：只影响「还没有任何用户」时的首次初始化（`POST /api/auth/setup`）。设置后，
初始化页面会多一个「初始化口令」输入框，口令不匹配返回 403。

**取值**：任意非空字符串，服务端做**逐字符相等**比较，不做 trim 与大小写归一。
建议 16 位以上随机串，且不要有首尾空格：

```bash
openssl rand -base64 24
npx wrangler secret put SETUP_TOKEN
```

**可选值**：留空 = 不校验（任何人先打开站点就能注册成管理员）。

**注意**：

- 管理员创建成功后，该接口永久失效（`WHERE NOT EXISTS (SELECT 1 FROM users)`），变量留着也没用，可以删。
- 它不参与登录校验，改它不会影响已有会话。

### CF_ACCOUNT_ID + CF_ANALYTICS_TOKEN（可选，成对出现）

**作用**：侧栏右下角「AI 用量圆环」。Worker 用这两个值调 Cloudflare GraphQL Analytics
（`aiInferenceAdaptiveGroups`）查**整个账户**当天（UTC）的 Workers AI neurons 消耗，按模型归入
向量 / 图片描述 / 洞察 / 其他，结果缓存 5 分钟。

**取值**：

```bash
npx wrangler whoami       # Account ID（32 位 hex）
```

- `CF_ACCOUNT_ID`：账户 ID。
- `CF_ANALYTICS_TOKEN`：控制台 My Profile → API Tokens 新建，权限只给 **Account Analytics: Read**，
  资源范围选目标账户。这是只读统计权限，不要给 Workers 编辑权限。

**可选值**：两者都不设 = 完全不显示圆环；只设一个 = 同样不显示（代码里是
`if (!CF_ACCOUNT_ID || !CF_ANALYTICS_TOKEN) return null`）。

**注意**：统计是**账户级**的，账户里其他 Worker 消耗的 AI 也会算进去；圆环只对管理员可见。
Token 过期或权限不足时，圆环位置显示错误信息，不影响其他功能。

### AI_PLAN（可选）

**作用**：只影响用量卡片上显示的「Free / Paid」字样；不改变任何调用行为，也不改变账户真实配额（免费额度仍按 10,000 neurons/天 对比显示）。

**取值**：`paid` → 显示 Paid；**其他任何值（含不设）** → 按 `free` 处理。

```bash
npx wrangler secret put AI_PLAN     # 输入 paid
```

### AI_GATEWAY_ID（可选）

**作用**：让走 **Claude** 的请求经过账户里的 AI Gateway（日志、缓存、限流、成本统计）。
实现方式是 `env.AI.gateway(id).getUrl("anthropic")` 拼出 baseURL。

**取值**：AI Gateway 的名称，例如 `default`。控制台 → AI → AI Gateway 里能看到。

**可选值**：留空/不设 = 直连 Anthropic。

**注意**：

- 只作用于 Claude 路径。自定义 OpenAI 兼容端点是**刻意直连**的（代码注释写明），设了也不会经过 Gateway。
- 填一个不存在的 Gateway 会让 Claude 调用失败，改动后建议先在设置页试跑一次洞察。
- 这是普通变量，不是密钥，但控制台里放 Plain text 更合适。

### IMAGE_DESCRIPTION_ENABLED（可选）

**作用**：实例级「AI 图片描述」总开关。开着时，网页上传的图片和微信收到的图片会调视觉模型
（`@cf/qwen/qwen3.8-27b`，约 30–45 neurons/张）写一句中文描述，描述进入全文搜索与语义检索。

**取值**：`0` / `false` / `off` / `no`（不区分大小写，前后空格忽略）= 关闭；**其他任何值**（`1`、`true`、
留空、随便一个字符串）都算开启。

```bash
# 控制台 Variables and Secrets → 类型选 Plain text
IMAGE_DESCRIPTION_ENABLED = false
```

**注意**：

- 关的是「视觉描述」，不影响向量检索与洞察；图片本身照常保存（R2 已绑定时）。
- 用户的设置页里还有一个「上传时自动生成图片描述」的个人开关，环境变量是更外层的强制开关：
  设成 false 时用户侧一并禁用，界面会说明「管理员已通过环境变量全局关闭」。
- 隐私笔记始终跳过图片描述，与这个变量无关。

### 不在环境变量里的配置

以下都在应用设置页里配，存 D1（密钥那部分用 `ENCRYPTION_KEY` 加密），不要塞环境变量：

| 配置项 | 位置 | 说明 |
| --- | --- | --- |
| Claude API key | 设置 › 洞察与搜索 | 加密存储，需要 `ENCRYPTION_KEY` |
| 自定义端点（Base URL / 模型 / key） | 设置 › 洞察与搜索 | OpenAI 兼容端点，直连不经 Gateway |
| 微信 iLink 绑定 | 设置 › 微信 | bot token 加密存储；绑定状态在 Durable Object 里 |
| 图片描述个人开关、模型选择、洞察计划 | 设置页 | 用户级偏好 |

### 本地开发（.dev.vars）

```bash
cp .dev.vars.example .dev.vars
```

`.dev.vars` 已在 `.gitignore` 里，不会提交。变量名与线上完全一致，只是取值的来源不同：

| 变量 | 本地是否必须 | 说明 |
| --- | --- | --- |
| `ENCRYPTION_KEY` | 要保存 API key 就必须 | 与线上不同值也可以，但密文不能跨环境复用 |
| `SETUP_TOKEN` | 否 | 本地首次初始化时校验 |
| `CF_ACCOUNT_ID` / `CF_ANALYTICS_TOKEN` | 否 | 想本地看用量圆环才需要 |
| `AI_PLAN` / `AI_GATEWAY_ID` / `IMAGE_DESCRIPTION_ENABLED` | 否 | 同上，行为与线上一致 |

> Workers AI 与 Vectorize 没有本地模拟（`wrangler.jsonc` 里标了 `"remote": true`），
> 本地 `npm run dev` 会直接调用线上服务，所以需要先 `npx wrangler login`。

---

## 首次访问与初始化

1. 打开 Worker 域名（`https://<worker>.<subdomain>.workers.dev`），或先在控制台
   Settings → Domains & Routes 绑自定义域名。
2. 页面进入「创建管理员账号」：邮箱 + 密码（至少 8 位）。
   设置了 `SETUP_TOKEN` 时还要填初始化口令。
3. 提交后自动登录并创建会话。之后 `/api/auth/setup` 永久关闭，不再开放注册。
4. 需要语义检索、洞察的话，去设置页填 Claude API key（或自定义端点），微信用户再扫码绑定。

D1 迁移不需要手动跑：Worker 在首次请求（或 Cron 触发）时读取 `d1_migrations`，把未应用的
`migrations/*.sql` 逐条在同一个事务里应用；失败则本次请求 500，下次请求重试。

---

## 升级、回滚与迁移

```bash
git pull
npm run deploy
```

- 迁移自动应用（见上），所以升级只有一步。`npm run db:migrate:remote` 仍可用，和运行时幂等等价。
- 涉及表结构的部署前，先记一个可回滚的时间点：

```bash
npx wrangler d1 time-travel info mote-db
```

- 代码回滚：`npx wrangler deployments list` 找到上一版，`npx wrangler rollback [deployment-id]`。
  注意**代码回滚不回滚表结构**，遇到新迁移改过的表要先确认旧代码能否跑。
- 数据库回滚：`npx wrangler d1 time-travel restore mote-db --bookmark=<id>`。

---

## 配额速查

免费套餐下 mote 实际会碰到的限制（账户级，含同账户其他 Worker）：

| 资源 | 免费额度 | mote 的用法 |
| --- | --- | --- |
| Workers 请求 | 100,000 次/天 | 页面与 API；Cron 每 15 分钟一次 |
| D1 | 行读 5M/天、行写 100k/天、存储 5GB | 全量数据；向量补算与洞察会扫全表 |
| Workers AI | 10,000 neurons/天（UTC 重置） | 向量、图片描述、洞察 |
| Vectorize | 存储 5M 维度、检索 30M 维度/月 | 1024 维/条 ≈ 4,800 条 memo 用满存储 |
| R2 | 10GB 存储、Class A 1M/月、Class B 10M/月 | 图片与语音附件 |
| Durable Objects | 100k 请求/天、13,000 GB-s/天 | 微信长轮询常驻，绑定后占用较多 |
| Workflows | 3,000 步骤/天 | 索引补算与洞察 |

---

## 常见问题

**构建失败：`✖ wrangler.jsonc 里没有找到 d1_databases.database_name`**
仓库里没有 `wrangler.jsonc`，或 D1 绑定被改坏了。跑 `npm run provision` 从 `wrangler.jsonc.demo`
生成一份（只写库名，不需要 id）。

**构建失败：`✖ 线上数据库有未应用的迁移`**
本地部署前的保护。先 `npx wrangler d1 time-travel info mote-db` 记时间点，再
`npm run db:migrate:remote`，然后重新部署。Workers Builds 会自动跳过这项检查。

**保存 API key 报「服务端尚未设置 ENCRYPTION_KEY」**
Worker 没读到这个 secret。`npx wrangler secret put ENCRYPTION_KEY` 后重新保存；
如果已经设了还报这条，检查是不是写到了别的环境/别的 Worker。

**上传图片报「没有绑定 R2 存储，无法上传图片」**
没有 R2 桶或绑定名不对。`npm run provision` 会按 `bucket_name` 创建/复用 `mote-media`，
或手动 `npx wrangler r2 bucket create mote-media`。

**看不到 AI 用量圆环**
`CF_ACCOUNT_ID` / `CF_ANALYTICS_TOKEN` 没成对配置，或当前账号不是管理员，或 Token 缺
`Account Analytics: Read` 权限。圆环显示的是整个账户的消耗，不是 mote 单独的。

**Vectorize 报维度/指标不匹配**
索引建好后维度与指标都不能改。删掉重建（`npx wrangler vectorize delete mote-memos`）再按
1024 / cosine 建，重建后所有向量要重新补算（设置页或 Workflow 触发）。

**搜索结果是空的 / 相关笔记不出现**
先确认 Vectorize 索引存在且有 `userId` metadata 索引；再看 Workers AI 是否可用（额度用尽时向量补算会失败）。

**改了 Worker 名字 / 库名后数据「没了」**
改名等于换资源：Worker 名变了域名就变，D1 名变了会指向新库。要沿用旧数据就保留原名字，
或者把旧库数据 `wrangler d1 export` 后导入新库。

---

## 安全清单

- 仓库是 public：任何密钥都只放控制台 / `wrangler secret put`，不要写进 `wrangler.jsonc`、
  `.dev.vars`（该文件已忽略）或提交信息。
- 部署完立刻创建管理员；担心被别人抢先就先把 `SETUP_TOKEN` 设上，创建完再删。
- `CF_ANALYTICS_TOKEN` 只给 `Account Analytics: Read`，不要复用有写权限的 Token。
- 轮换密钥（`ENCRYPTION_KEY`）前先准备好要重填的凭据清单，换完立即重配。
- 定期看 `npx wrangler deployments list` 与 D1 的 Time Travel 书签，出问题能退回。
