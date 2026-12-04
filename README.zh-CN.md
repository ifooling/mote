# mote

[English](README.md) · 中文

**本仓库是 [uxgnod/yaf](https://github.com/uxgnod/yaf) 的 fork。** 它不是上游官方版本，也不代表上游作者。上游版权与 [AGPL-3.0](LICENSE) 授权一并保留，本 fork 的全部改动都公开在提交历史里。

mote 是一个开源、可自部署的 [flomo](https://flomoapp.com) 复刻笔记应用——收好每一颗粒念。单个 Cloudflare Worker 同时提供 React 前端与 API；D1 存放数据，Vectorize 与 Workers AI 提供检索和洞察。免费套餐即可完整运行。

<p align="center">
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/ifooling/mote"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare"></a>
</p>

<p align="center"><img src="docs/screenshots/hero.png" alt="mote：层级标签、热力图、Markdown 编辑器，中英文笔记" width="860"></p>

## 本 fork 相对上游的改动

- **更名为 mote**：应用名、界面文案、favicon 与品牌标记、CLI（`mote-cli`，命令 `mote`），以及所有 Cloudflare 标识（`mote-db`、`mote-memos`、`mote-media`、`mote-index` / `mote-insight`，以及 `mote_sid` / `mote_pat_` / `mote_share_` 三个 Cookie 与 Token 前缀）都已改名。不保留任何上游标识，所以这是一次全新部署，而不是原地升级——见[更名为 mote](#更名为-mote)。
- **视觉重设计**：统一图标体系、3 套配色（松烟素笺 / 青岚靛墨 / 陶釉暖茶）、明暗与跟随系统主题，侧栏新增 `/explore` 漫游入口。
- **统计页与附件库**：新增 `/stats`（总数、来源分布、标签 Top、连续写作天数、年度热力图与月度趋势）与 `/attachments`（图片 / 语音 / 文件网格，可跳回原 memo）。
- **CodeMirror 6 编辑器**，支持正文内嵌图片，取代上游的纯文本框。
- **更完整的 Markdown**：可点击的任务框、Mermaid、Obsidian 风格 Callout、代码高亮与复制、双层引用、斑马纹表格、可选的长笔记折叠。
- **公开笔记与分享链接**：可设密码、有效期、访问次数，并支持即时撤回。
- **移除 AI 自动判定与待办视图**：隐私只由手动标记，隐私 memo 自动排除出向量、导出与分享。
- **视图与搜索语法**：可把标签 / 搜索条件保存成侧栏视图；搜索框支持 `tag:`、`has:`、`is:`、`source:`、`before:`、`after:`、`pinned:`；`⌘/Ctrl+K` 命令面板可新建、搜索、切标签 / 视图 / 主题。支持存量的 memo 计算属性（`memos.props`）。
- **运行时自动迁移**：Worker 自己应用未执行的 D1 迁移，升级只需部署。

下面列出的其他能力——混合检索、定时洞察、MCP、API Token、CLI、微信收录、导出——均来自上游，仍然可用。

## 功能

### 写作与编辑

- **CodeMirror 6 编辑器**：Markdown 所见即所得预览——正在编辑的行保留源码，其余行收起标记，标题、列表、引用、加粗 / 斜体 / 删除线、行内代码、链接、`#标签`、`:emoji:`、内嵌图片与任务框按排版显示；同时支持 `#标签` 与 `:emoji:` 自动补全、列表自动续写、按平台显示的快捷键提示，以及 `⌘/Ctrl+B`（加粗）、`⌘/Ctrl+I`（斜体）、`⌘/Ctrl+K`（命令面板）、`⌘/Ctrl+Shift+K`（行内代码）、`⌘/Ctrl+Enter`（保存）、`Esc`（取消）。
- **正文内嵌图片**：工具栏选图、粘贴截图或把文件拖进编辑器，图片会按光标位置插入为 `![图片](/api/attachments/…)`，待上传时先用本地 blob 在正文里预览，保存在笔记正文中，并随 memo 在保存时一起上传。限制：单张 8 MB、单次 24 MB、每条 9 张；支持 JPEG / PNG / GIF / WebP / AVIF（拒绝 SVG）。点击正文图片可放大预览，删掉对应的 Markdown 行即删除文件。需要 R2 绑定。
- **完整 Markdown 渲染**：
  - **任务列表**：直接在 memo 卡片上点复选框，切换 `[ ]` / `[x]` 并自动写回 Markdown。
  - **Emoji 短代码**：支持 `:tent:`、`:+1:` 等 GitHub 标准短代码（`gemoji`）。
  - **Mermaid 图表**：`` ```mermaid `` 代码块按需渲染，切换主题时自动重绘。
  - **Callout**：Obsidian 风格 `> [!note]`、`> [!tip]`、`> [!warning]`、`> [!caution]` 等，也支持 `> [!注意]` 这类中文别名。
  - **代码块**：`highlight.js` 高亮、语言角标、一键复制。
  - **双层引用**：普通引用显示为强调条；最后一行以 `— ` 或 `——` 开头的引用渲染成衬线体摘抄卡片，来源落在右下角。
  - **表格与长笔记**：Markdown 表格斑马纹；在设置里开启「折叠长笔记」后，超过约 15 行的 memo 折叠成预览，可平滑展开 / 收起。默认关闭，列表始终展示全文；搜索、单条定位与单条笔记页不受折叠影响。
- **手动隐私标记**：在内置的「隐私」视图里把含密钥、账号等内容的 memo 手动标记为隐私。本地确定性规则把敏感值遮挡为 `••••`，同时保留标题和纯标签行可被搜索；该 memo 会退出语义向量、API Token 与导出，并立即取消公开、撤回全部分享链接。
- **来源徽章与自动标签**：每条 memo 显示来源（网页 / 微信 / CLI / API / MCP），可在设置里为每个来源配置自动追加的标签。

<p align="center"><img src="docs/screenshots/editor.png" alt="在 CodeMirror 中编辑 memo：Mermaid、表格与标签的 Markdown 源码" width="680"></p>

<sub>在 CodeMirror 中编辑 memo：直接写 Markdown，底部是工具栏与保存快捷键。</sub>

<p align="center"><img src="docs/screenshots/image-lightbox.png" alt="正文图片的放大预览" width="860"></p>

<sub>点击正文图片可放大预览。</sub>

### 整理与阅读

- **层级标签**：自动提取 `#标签` 与 `#a/b/c`，忽略代码块和 `# 标题`。写入时把祖先标签一并存进 `memo_tags`（`a/b/c` 同时存 `a`、`a/b`），所以父标签筛选是精确 membership，也会自然包含所有子标签；侧栏以可折叠树形展示各标签数量。
- **置顶**：在 memo 的 `⋯` 菜单里置顶，置顶条目会浮在「全部笔记」时间线最上方；API、CLI（`mote pin` / `mote unpin`）与 MCP（`pin_memo`）同样支持。
- **保存视图**：把标签 / 搜索 / 属性条件存成侧栏视图，一键切换；`/views` 是视图管理页，可新建、编辑、删除、排序，并提供「图标 / 表情」选择弹层（支持搜索、粘贴 emoji、恢复默认图标）。视图编辑器提供可嵌套的条件树（AND/OR/NOT）、高级 JSON、服务端验证与预览；内置模板（置顶、最近编辑、公开、未公开、未完成任务、链接或代码、带图片、带附件、微信收录、正文关键词等）可一键填充，空条件或已有条件时分别替换 / 追加。筛选条件以版本化 AST 存在服务端，支持任意嵌套的 AND / OR / NOT；视图可以和搜索、标签叠加，刷新或换设备都不会丢。
- **搜索语法**：搜索框支持 `tag:读书`、`has:image`、`has:task`、`has:code`、`is:public`、`source:wechat`、`after:2024-01-01`、`before:2024-02`、`pinned:`，可与自由文本混用；日期也接受 `today` / `7d` / `2w`。
- **计算属性**：写入时用共享解析器算出 `title`、`has_link`、`has_code`、`has_task_list`、`has_incomplete_tasks`、`has_inline_image`，存入 `memos.props`；卡片底部显示属性徽章，搜索语法和保存视图直接复用这些结果。存量数据由后台 Workflow 分批补算。
- **命令面板**：`⌘/Ctrl+K` 打开，可新建笔记、搜索、切换标签 / 视图 / 主题配色，或跳转到日历、统计、附件、洞察和设置。
- **归档与回收站**：在 `⋯` 菜单里归档 memo，它会从时间线、搜索、公开页和洞察材料中消失，但不会删除；删除则先移入回收站，正文和附件都会保留、可随时恢复，30 天后由定时任务彻底清除。进入回收站时分享链接会立即失效。
- **侧栏与统计**：memo 总数、各标签数量、16 周活跃热力图。
- **统计与附件库**：`/stats` 汇总总数、来源分布、标签 Top、连续写作天数、年度热力图与近 12 个月趋势；`/attachments` 以网格展示图片 / 语音 / 文件，按时间倒序分页，每个附件都能跳回所属 memo。
- **日历**：月视图按天显示 memo 数量，点选某一天查看当天的时间线，可切换月份或一键回到今天。
- **主题与配色**：亮色 / 暗色 / 跟随系统，各配 3 套配色——松烟素笺 `sage`、青岚靛墨 `indigo`、陶釉暖茶 `clay`。
- **响应式布局**：时间线、日历、编辑器、搜索、设置与洞察都适配手机屏幕。
- **导出**：全部、按标签或按保存视图导出为 Markdown / JSON。

<p align="center">
  <img src="docs/screenshots/themes/sage.png" alt="松烟素笺，亮色" width="380">
  <img src="docs/screenshots/themes/indigo.png" alt="青岚魁墨，亮色" width="380">
</p>
<p align="center">
  <img src="docs/screenshots/themes/clay.png" alt="陶釉暖茶，亮色" width="380">
  <img src="docs/screenshots/themes/sage-dark.png" alt="松烟素笺，暗色" width="380">
</p>

<sub>三套配色——松烟素笺、青岚鰿墨、陶釉暖茶——以亮色展示，另附松烟素笺的暗色。</sub>

<p align="center"><img src="docs/screenshots/mobile.png" alt="手机尺寸下的布局" width="260"></p>

<sub>窄屏下侧栏收起，时间线切换为单列。</sub>

### 公开笔记、分享与隐私

- **公开笔记**：把 memo 设为公开后，会出现在 `/explore` 时间线与独立的 `/m/:id` 页面，无需登录即可阅读。公开页标题、描述与列表开关在「设置 › 分享与公开」里配置。
- **分享链接**：每条 memo 可创建多个 `/s/:token` 链接，支持 6–64 位密码、1 / 7 / 30 天或永久有效期、访问计数、重置密码与即时撤回。密码解锁按浏览器保留 12 小时；连续 8 次错误会锁定该链接与 IP 15 分钟。
- **默认可见性**：可选网页与 CLI 新建的 memo 默认「仅自己」或「公开」。MCP、微信、洞察保存的 memo 始终为仅自己。
- **不静默泄露**：把 memo 改为隐私会立刻取消公开，并撤回它所有分享链接。

<p align="center"><img src="docs/screenshots/share-dialog.png" alt="分享弹窗：密码与有效期选项" width="581"></p>

<sub>创建分享链接：可选密码、有效期，支持查看次数、重置密码与即时撤回。</sub>

<p align="center"><img src="docs/screenshots/explore.png" alt="公开漫游页 /explore" width="860"></p>

<sub>公开时间线 <code>/explore</code>，无需登录即可访问。</sub>

<p align="center"><img src="docs/screenshots/share-unlock.png" alt="通过分享链接打开的 memo" width="860"></p>

<sub>通过 <code>/s/:token</code> 打开的分享笔记。</sub>

<p align="center"><img src="docs/screenshots/settings-sharing.png" alt="设置：默认可见性、公开主页与分享链接" width="600"></p>

<sub>设置 › 分享与公开：默认可见性、公开主页，以及全部有效与已失效链接。</sub>

<p align="center"><img src="docs/screenshots/privacy-lens.png" alt="隐私 memo 的本地遮挡" width="664"></p>

<sub>隐私 memo 在本地遮挡：敏感值变成 `••••`，标题、说明与标签仍可被搜索。</sub>

### AI 检索与洞察

- **混合检索**：D1 FTS5 + 中文分词，结合 Vectorize 里的多语言 `bge-m3` 向量，用 RRF 合并；可选混合 / 仅关键词 / 仅语义，按相关度或时间排序，结果带匹配来源徽章并高亮关键词。
- **相关笔记**：每条 memo 都能按向量相似度列出最接近的笔记。
- **定时洞察**：按每天 / 每周 / 每月 / 自定义 cron 的计划回顾 memo，生成 Markdown 报告，提炼反复出现的主题、新连接、未完成事项与值得追问的问题。每条结论都带日期引用，可跳回原文；标签频次与未勾选任务在提示前由代码统计。计划可配置时间窗口、标签范围、视角、额外提示词与模型。
- **模型选择**：可选免费或付费套餐里的任意 Workers AI 模型，支持的模型可开启思考模式；也可以填自己的 Claude API Key（用 `ENCRYPTION_KEY` 加密存储），或接入任意 OpenAI 兼容端点（Base URL + 模型 + API Key，直连、不经 AI Gateway）。
- **反馈与沉淀**：可对报告评分，也能把报告存回时间线变成一条 memo。
- **AI 用量圆环（可选）**：管理员可查看当天（UTC）整个账号的 Workers AI neurons 消耗，按向量 / 图片描述 / 洞察 / 其他拆分。

### 多端收录

- **微信（实验性，非官方协议）**：扫码绑定微信 ClawBot，文字、图片、语音消息都会变成 memo，并回复「已记录」；图片显示为缩略图，语音保留转写并可在浏览器里播放。支持配置收录规则与验证码步骤。
- **CLI**：`mote` 命令通过浏览器设备码登录，在终端里新增、搜索、查看标签与导出。
- **API Token**：可撤销的 scoped Token（`memos:read`、`memos:write`、`export`、`insights:read`），支持过期时间，明文只显示一次。
- **MCP 服务**：`/mcp` 提供 Streamable HTTP 端点，向 Claude Code 等 MCP 客户端暴露 `search_memos`（支持 `view` 参数）、`list_memo_views`、`get_memo`、`add_memo`、`get_related`、`list_tags`、`list_insights`。

<p align="center"><img src="docs/screenshots/search-hybrid.png" alt="混合检索结果，带关键词与语义徽章" width="600"></p>

<sub>混合检索：关键词命中会高亮，语义命中带相似度徽章。</sub>

<p align="center"><img src="docs/screenshots/related.png" alt="memo 下方按相似度排序的相关笔记" width="600"></p>

<sub>每条 memo 下方的相关笔记，按向量相似度排序。</sub>

<p align="center"><img src="docs/screenshots/insights-report.png" alt="一份带引用的每周洞察报告" width="700"></p>

<sub>每周洞察报告，每条结论都能跳回来源 memo。</sub>

### 运维

- **零运维迁移**：Worker 在首次请求或定时任务时检查 `d1_migrations`，把未执行的 `migrations/*.sql` 逐条拆分，在同一个 `batch()` 事务里应用，与 `npm run db:migrate:remote` 幂等。
- **部署前检查**：`npm run deploy` 在 D1 绑定缺 `database_name`、或线上仍有未应用迁移时拒绝执行。
- **账号与会话**：首次运行创建管理员（可用 `SETUP_TOKEN` 保护），修改密码会让其他设备会话失效，可查看会话并远程退出其他设备。

<p align="center"><img src="docs/screenshots/wechat.png" alt="微信连接页，二维码已模糊" width="600"></p>

<sub>扫码绑定微信 ClawBot（此处二维码已模糊）。</sub>

<p align="center"><img src="docs/screenshots/settings-api.png" alt="API Token、MCP 与 CLI 配置、自动标签" width="600"></p>

<sub>设置 › API Token：Token 列表、MCP 与 CLI 配置命令，以及按来源自动追加标签。</sub>

## 技术栈

- **运行时**：Cloudflare Workers（Hono）+ Static Assets（React SPA），单个 Worker 托管全部。
- **存储**：D1（SQLite + FTS5）、Vectorize（1024 维 cosine）、R2 存放附件（可选）、Durable Objects 承担微信长轮询。
- **AI**：Workers AI（`@cf/baai/bge-m3` 向量、可选洞察模型）或 Claude，经 AI Gateway 路由；Workflows 负责重建索引与生成洞察；每 15 分钟的 cron 启动到期计划并补齐缺失向量。
- **前端**：React 19 + Vite（`@cloudflare/vite-plugin`，本地跑在 `workerd` 里）+ CodeMirror 6。
- **Markdown**：marked（GFM）+ highlight.js + Mermaid + gemoji + DOMPurify。

## 环境要求

- Node.js 20+ 与 npm
- 一个 Cloudflare 账号（免费套餐即可）
- 可选：内嵌图片与微信附件需要 R2

## 本地开发

```bash
npm install
npm run db:migrate:local   # 初始化本地 D1；Worker 首次请求时也会自动迁移
echo "ENCRYPTION_KEY=$(openssl rand -base64 32)" >> .dev.vars
# Workers AI 与 Vectorize 没有本地模拟，本地开发会调用线上服务（需要 wrangler login）
npm run dev                # http://localhost:5173
```

首次访问会打开「创建管理员账号」页面。

## 部署到 Cloudflare

完整部署说明（资源清单、每个变量的作用与可选值、配额与常见问题）见 [`docs/deploy-cloudflare.md`](docs/deploy-cloudflare.md)。

### 一键部署

上面的按钮会把仓库复制到你自己的 GitHub 账号，按 `wrangler.jsonc` 自动创建 D1（`mote-db`）、Vectorize（`mote-memos`）、R2（`mote-media`）、微信用的 Durable Object 和 Workers AI 绑定，然后用 Workers Builds 构建并部署。需要填的 secret 来自 [`.dev.vars.example`](.dev.vars.example)：设置页会要 `ENCRYPTION_KEY`（用 `openssl rand -base64 32` 生成），可选再填 `SETUP_TOKEN` 和 AI 用量那一对。

配置文件只声明绑定——绑定必须在部署时存在，读不到运行时变量。其余配置（`ENCRYPTION_KEY`、`SETUP_TOKEN`、`CF_ACCOUNT_ID`、`CF_ANALYTICS_TOKEN`、`AI_PLAN`，以及可选的 `AI_GATEWAY_ID` / `IMAGE_DESCRIPTION_ENABLED`）统一放在 Worker 的 **Settings → Variables and Secrets**；`keep_vars: true` 保证 `wrangler deploy` 不会清掉它们。完整注释模板与全部变量清单见 [`wrangler.jsonc.demo`](wrangler.jsonc.demo)，用 `cp wrangler.jsonc.demo wrangler.jsonc` 从它开始改。

完成后打开 Worker 地址，创建管理员账号即可。D1 迁移会在首次请求时自动应用，新库不需要额外操作。

设置页上 Vectorize 那几项：索引名随意，**维度保持 1024**，**指标选 cosine**。`bge-m3` 输出 1024 维向量，代码把返回的 score 当 0–1 相似度用（搜索与相关笔记的阈值、相似度条），只有余弦满足这个前提；指标建好就不能改，换错只能删索引重新算全部向量。

### 手动部署

仓库里的 D1 绑定只写了库名 `mote-db`，没有 `database_id`：部署时 wrangler 先按名字复用同名库，名字对不上才新建，所以 id 从不进版本库，clone 下来直接就能部署。`npm run provision` 负责补齐自动开通覆盖不到的部分——Vectorize 索引（含 `userId` metadata 索引），顺带核对 D1 / R2；幂等，`npm run provision -- --dry-run` 只打印计划。

Cloudflare 资源全部按新名字创建：`mote-db`、`mote-memos`、`mote-media`，以及 `wrangler.jsonc` 里声明的 `mote-index` / `mote-insight` 两个 Workflow。请按下文重新创建；沿用上游 `yaf` 旧资源名的部署不被支持。

运行时变量与密钥不写进配置文件：在控制台（或 `npx wrangler secret put` / `npx wrangler vars`）配一次，并保留 `keep_vars: true` 以免部署时被清掉。清单见 [`wrangler.jsonc.demo`](wrangler.jsonc.demo) 末尾。

```bash
npx wrangler login
npm run provision                      # 创建/核对 D1、R2 与 Vectorize 索引（不需要任何 id）
npx wrangler secret put SETUP_TOKEN    # 建议设置：避免别人抢先占走管理员账号
openssl rand -base64 32 | npx wrangler secret put ENCRYPTION_KEY
npm run deploy                         # preflight 会检查绑定名与待应用的迁移
```

设置 `SETUP_TOKEN` 后，初始化页面会要求填写它。管理员账号创建完成后，`/api/auth/setup` 永久关闭。

### 自动部署（Git 集成）

Workers Builds 跟着 `main` 自动部署时不需要配任何构建变量：绑定只写名字，已部署 Worker 上的同名 D1 绑定会被直接继承，资源 id 留在 Cloudflare 一侧，仓库里始终没有它。

`npm run deploy` 依次跑 preflight、`vite build`、`wrangler deploy`。preflight 在 Workers Builds 里只核对配置，迁移仍由 Worker 首次请求自动应用；本地部署时它还会检查线上有没有待应用的迁移。

### 可选：AI 用量圆环

侧栏右下角显示当天（UTC）整个账号的 Workers AI neurons 消耗，仅管理员可见，未配置时不显示。

1. 用 `npx wrangler whoami` 或 Cloudflare 控制台找到 Account ID。
2. 创建一个只有 **Account Analytics: Read** 权限的 API Token，然后写入 secret：
   ```bash
   npx wrangler secret put CF_ACCOUNT_ID
   npx wrangler secret put CF_ANALYTICS_TOKEN
   npx wrangler secret put AI_PLAN     # 可选：付费套餐填 paid
   npm run deploy
   ```
3. 用量缓存 5 分钟，按模型归入向量 / 图片描述 / 洞察 / 其他。

## 升级

未执行的 D1 迁移会在运行时自动应用，所以升级流程是：拉取新代码，执行 `npm run deploy`。

涉及表结构的部署前，先记录一个可回滚的时间点：

```bash
npx wrangler d1 time-travel info mote-db
```

### 更名为 mote

所有标识都从 `yaf` 换成了 `mote`：Worker 服务名、D1 库、Vectorize 索引、R2 桶、两个 Workflow，以及 `mote_sid` / `mote_pat_` / `mote_share_` 三个 Cookie 与 Token 前缀。代码不会去读旧名字，所以已有部署请当作可丢弃的：

1. 按[部署到 Cloudflare](#部署到-cloudflare) 重新创建 `mote-db`、`mote-memos`、`mote-media` 后部署；新 Worker 服务会在首次请求时自己应用迁移。
2. 首次访问时重新创建管理员账号（可以用 `SETUP_TOKEN` 兜底），并重新签发 API Token、重新执行 CLI 登录、重配 MCP——旧的 `yaf_pat_…` Token 会被拒绝，旧的 `yaf_sid` 会话也失效。
3. 重新扫码绑定微信：绑定状态存在服务的 Durable Object 里，不会跟着改名迁移过去。
4. 把自定义域名 / 路由指到新服务，然后删除旧的 `yaf` 服务、D1 库、Vectorize 索引、R2 桶以及 `yaf-index` / `yaf-insight` 两个 Workflow。

### v1.1.0

- 新增：网页内嵌图片附件。复用已有的 `MEDIA` R2 桶；未绑定 R2 时上传接口会明确报错，其余功能照常可用。
- 迁移 `0011_web_uploads.sql` 会在运行时自动应用，也可手动执行 `npm run db:migrate:remote`。
- 没有新增 secret 或 Cloudflare 资源。
- 文档统一收拢到本 README，移除了 `docs/AGENT-*.md`、`CONTRIBUTING.md`、`TRADEMARKS.md` 与 `CHANGELOG.md`。

## CLI

```bash
npm install -g mote-cli
mote login --host https://<你的域名>   # 浏览器里确认登录，Token 保存在 ~/.config/mote/
echo "想法 #inbox" | mote add
mote search 关键词 --tag inbox
mote tags
mote export --tag inbox --format md -o inbox.md
```

在仓库里使用：`npm run cli:build && node packages/cli/dist/index.js`。详见 [packages/cli/README.md](packages/cli/README.md)。

## MCP

在「设置 › API Token」创建 Token，然后：

```bash
claude mcp add --transport http mote https://<你的域名>/mcp --header "Authorization: Bearer <token>"
```

## HTTP API

| 分类 | 端点 |
| --- | --- |
| 认证 | `/api/auth/status`、`setup`、`login`、`logout`、`me`、`password`、`sessions` |
| Memo | `/api/memos`（列表 / 搜索 / 新增，`?view=` 应用保存视图、`&order_by=newest / oldest / updated` 排序，`?day=&tz=` 取某一天）、`/api/memos/:id`（读取 / 修改 / 软删除，`?permanent=1` 彻底删除）、`/raw`、`/related`、`/visibility`、`/archive`、`/restore`、`/shares`、`/labels/:label`、`/api/memos/counts` |
| 保存视图 | `/api/views`（列表 / 新增）、`/api/views/:id`（读取 / 改名 / 改筛选 / 删除）、`/api/views/order`（重排）、`/api/views/validate`、`/api/views/preview`（校验 / 预览） |
| 标签与统计 | `/api/tags`、`/api/stats?tz=`（加 `&month=YYYY-MM` 返回该月按天聚合）、`/api/stats/detail?tz=`（统计页） |
| 索引 | `/api/search/status`、`/api/search/reindex` |
| 公开访问 | `/api/public/site`、`/api/public/explore`、`/api/public/memos/:id`、`/api/public/shares/:token[/unlock|/lock]` |
| 设置 | `/api/settings/public`、`/default-visibility`、`/ai`、`/auto-tags`、`/uploads` |
| Token 与设备登录 | `/api/tokens`、`/api/device/code`、`/api/device/:userCode` |
| 洞察 | `/api/insights`、`/api/insights/plans`、`/api/insights/:id/feedback`、`/save` |
| 导出 | `/api/export?tag=&view=&format=md\|json` |
| 附件 | `/api/attachments`（附件库列表，`?kind=&cursor=`）、`/api/attachments/:id`、`/api/public/attachments/:id` |
| 微信 | `/api/wechat`、`/api/wechat/qrcode`、`/api/wechat/rules` |
| MCP | `POST /mcp`（需要 Bearer Token） |

## 许可证与致谢

- 本 fork 与上游均以 [GNU AGPL-3.0](LICENSE) 授权。
- `packages/cli/` 以 [MIT](packages/cli/LICENSE) 授权。
- 第三方代码与依赖：见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 原始项目与版权：[uxgnod/yaf](https://github.com/uxgnod/yaf)。
