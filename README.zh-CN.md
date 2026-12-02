# yaf — Yet Another Flomo

[English](README.md) · 中文

**yaf 是一个开源、可自部署的 [flomo](https://flomoapp.com) 复刻**，跑在 Cloudflare 上，用免费套餐即可完整运行，集成了现代化 Markdown 编辑器、公开笔记与加密分享、手动隐私保护以及 AI 原生检索与洞察能力。

<p align="center"><img src="docs/screenshots/hero.png" alt="yaf：层级标签、热力图、Markdown 编辑器，中英文笔记" width="860"></p>

> **当前版本：`v1.0.0`**（基于 [uxgnod/yaf](https://github.com/uxgnod/yaf) 深度演进）。升级前请先查看 [CHANGELOG.md](CHANGELOG.md)。如果你只需要最初没有 AI 的极简版本，可以使用 [`v0.1.0`](https://github.com/ifooling/yaf/tree/v0.1.0) 标签。

- **开源与自部署**：代码采用 [AGPL-3.0](LICENSE) 授权，数据完全掌握在你自己的 Cloudflare 账号中，单个 Worker 即可同时托管全部前后端与 API。
- **Cloudflare 免费套餐可用**：Workers、D1、Vectorize、Workers AI、Workflows、Durable Objects、AI Gateway 均提供免费额度；仅存储微信图片/语音的 R2 需要在控制台开通（同样有免费额度），不开也能使用全部核心功能。
- **开箱即用的写作与阅读体验**：内置 CodeMirror 6 编辑器、可直接在卡片勾选的任务列表、Emoji 短代码、Mermaid 图表、Callout 提示框、代码高亮与一键复制、长笔记自动折叠，以及 3 套主题配色（松烟素笺 / 青岚靛墨 / 陶釉暖茶）与明暗切换。
- **公开笔记与隐私兼得**：支持将单条笔记公开到 `/explore` 漫游页或生成带密码、有效期和撤回能力的分享链接；同时保留纯手动的隐私标记与本地规则遮挡，隐私笔记自动排除出语义索引、导出、公开页和分享。
- **AI 原生**：
  - **混合检索**：同时结合关键词与多语言语义向量，找到用词不同但意思相近的 memo，每条 memo 均可查看「相关笔记」；
  - **定时洞察**：按计划回顾 memo，提炼反复出现的主题、新连接与值得追问的问题，每条结论附带原文引用；
  - **开放生态**：内置 MCP 服务器（`/mcp`）、Scoped API Token、`yaf` 命令行工具与 Markdown/JSON 导出，方便接入 Claude Code 等各类 AI 助手。
- **零运维自动迁移**：Worker 启动时自动按事务应用未执行的 D1 迁移脚本，升级只需同步代码并重新部署。

## 目录

- [v1.0.0 亮点](#v100-亮点)
- [功能一览](#功能一览)
- [截图](#截图)
- [技术栈](#技术栈)
- [本地开发](#本地开发)
- [安装到 Cloudflare](#安装到-cloudflare)
  - [AI 用量圆环（可选）](#ai-用量圆环可选)
- [MCP](#mcp)
- [CLI](#cli)
- [项目结构](#项目结构)
- [API](#api)
- [升级](#升级)
- [版本历史](#版本历史)
- [社区](#社区)
- [许可证](#许可证)

## v1.0.0 亮点

- **全站视觉体系重设计**：统一的无衬线标题排版（仅摘抄引用保留衬线体）、全新自定义线性图标、侧栏新增「漫游」入口直达 `/explore`，支持 **松烟素笺 / 青岚靛墨 / 陶釉暖茶** 3 套配色与亮色 / 暗色 / 跟随系统模式。
- **CodeMirror 6 编辑器与增强 Markdown**：支持语法高亮、`#标签` 与 `:emoji:` 短代码自动补全、列表续行、`⌘/Ctrl+B/I/K` 格式化与跨平台快捷键提示；渲染层支持 **卡片内直接点击勾选任务框并自动保存**、Emoji 短代码、Mermaid 图表（跟随主题重绘）、Obsidian 风格 `> [!note]` Callout（含中文别名）、代码块高亮与一键复制、表格斑马纹、长笔记自动折叠以及自定义确认弹窗。
- **公开笔记与加密分享**：支持公开主页 `/explore`、单条公开页 `/m/:id`、带可选密码/有效期/访问次数与防爆破保护的分享链接 `/s/:token`，并支持在「设置 › 分享与公开」配置新建笔记的默认可见性。
- **纯手动隐私保护**：移除 AI 自动判定（Clef）与待办视图以消除不必要的 AI 额度消耗和误判；保留「隐私」视图，采用本地确定性规则逐行遮挡敏感值（保留纯标题和标签行便于检索），标记隐私时自动下线公开状态并撤回全部分享链接。
- **运行时自动数据库迁移**：Worker 首次请求或定时任务触发时自动检查 `d1_migrations` 并按单条语句 `batch()` 事务应用 `migrations/*.sql`，与手动 `wrangler d1 migrations apply` 幂等兼容。

## 功能一览

### 写作、编辑与阅读体验
- **CodeMirror 6 编辑器**：Markdown 语法高亮、`#标签` 与 `:emoji:` 自动补全、列表自动续行；支持 `⌘/Ctrl+B`（加粗）、`⌘/Ctrl+I`（斜体）、`⌘/Ctrl+K`（行内代码）、`⌘/Ctrl+Enter`（提交）和 `Esc`（取消），并按操作系统自动显示 `⌘` 或 `Ctrl` 提示。
- **图片附件**：点工具栏的图片按钮、直接粘贴截图或把文件拖进编辑器，图片会以 Markdown 图片语法插到光标处（就在正文里，不是附加在末尾）；发送时再随正文一起上传原图，单张 ≤ 8 MB、每次总量 ≤ 24 MB、每条笔记最多 9 张。正文里的图片点一下可看大图；删掉那一行 Markdown 就删掉图片。微信附件仍以缩略图形式附在正文下方。可选开启「设置 › 洞察与搜索 › 图片附件」里的自动描述，描述会参与全文与语义检索。
- **丰富的 Markdown 渲染**：
  - **可交互任务列表**：在私人笔记卡片上直接点击任务复选框即可切换勾选状态并自动保存回 Markdown 原文；
  - **Emoji 短代码**：支持标准 GitHub 短代码（基于 `gemoji`，如 `:tent:`、`:+1:`）；
  - **Mermaid 图表**：` ```mermaid ` 代码块懒加载渲染，跟随亮/暗色主题自动重绘；
  - **Callout 提示框**：支持 Obsidian 风格 `> [!note]`、`> [!tip]`、`> [!warning]` 等及中文别名（如 `> [!注意]`、`> [!提示]`）；
  - **代码块增强**：基于 `highlight.js` 着色，显示语言标签并提供右上角一键复制按钮；
  - **两档引用排版**：普通引用使用轻量竖线样式；末行以 `— ` 或 `——` 标明来源的摘抄自动渲染为衬线体与大引号样式；
  - **表格与长文优化**：Markdown 表格带斑马纹；超过约 15 行的长笔记自动折叠并提供平滑展开/收起按钮；所有危险操作均采用统一风格的自定义确认弹窗。
- **标签与热力图**：自动从正文提取 `#标签` 与多级嵌套 `#a/b/c`（自动忽略代码块、`# 标题`）；点击标签即可按层级筛选；侧边栏展示笔记/标签/天数统计与最近 16 周热力图。
- **主题与配色**：支持亮色 / 暗色 / 跟随系统 3 种明暗模式，以及 **松烟素笺 / 青岚靛墨 / 陶釉暖茶** 3 套配色方案。

### 公开笔记、分享与隐私保护
- **公开笔记与漫游**：将单条 memo 设为「公开」后即展示于公开主页 `/explore` 与独立页面 `/m/:id`，访客无需登录即可阅读；侧边栏提供「漫游」快捷入口。
- **加密分享链接**：每条笔记可创建多个独立分享链接 `/s/:token`，支持可选 6–64 位访问密码、有效期（1/7/30 天或永久）、访问计数、重置密码与随时撤回；密码解锁按浏览器保持 12 小时，连续输错 8 次锁定该链接 + IP 15 分钟。
- **默认可见性**：在「设置 › 分享与公开」中可设置网页端与 CLI 新建笔记的默认可见性（仅自己 / 公开）；MCP、微信收录与洞察保存始终保持「仅自己」。
- **手动隐私标记与本地遮挡**：随时将包含账号、密钥、卡号等敏感信息的 memo 标记为「隐私」并归入侧边栏「隐私」视图；系统以本地规则逐行将敏感值遮挡为 `••••`（保留纯标题行与 `#标签` 行便于检索），同时将其移出语义向量、API Token 访问与导出结果，并立即取消公开及撤回所有关联分享链接。

### AI 原生检索与洞察
- **混合检索与相关笔记**：结合关键词检索（D1 FTS5 + 中文切词）与多语言语义向量（Workers AI `bge-m3` + Vectorize），使用 RRF 融合排序；支持 `⌘/Ctrl+K` 快捷搜索、命中来源标记与关键词高亮；每条 memo 下方可展开按相似度排序的「相关笔记」。
- **定时洞察报告**：支持每天 / 每周 / 每月 / 自定义 Cron 计划回顾笔记，提炼「反复出现的主题 / 新的连接 / 想做未做 / 值得追问的问题」，正文支持 Markdown 并附带可点击跳转的原文引用；标签频次与未勾选任务等客观数据由代码精确计算后提供给模型。可选多种 Workers AI 免费/付费模型或自带 Claude API Key，并支持反馈与一键保存为 memo。
- **AI 用量圆环（可选）**：侧边栏右下角可为管理员展示当日（UTC）账户 Workers AI neurons 用量与各功能占比。

### 多端收录与开放接口
- **微信收录（实验性，非官方协议）**：扫码连接微信 ClawBot，发送的文字、图片、语音自动转为 memo 并回复「已记录」；图片展示缩略图，语音保留转写文本并支持浏览器内直接播放。
- **MCP / API Token / CLI**：内置 Streamable HTTP MCP 服务器（`/mcp`）；支持按权限 scope（`memos:read`、`memos:write`、`export`、`insights:read`）签发可过期、可撤销的 API Token；配套 `yaf` 命令行工具（支持设备码登录、写入、搜索、标签查看与导出）。
- **来源标识与数据导出**：每条 memo 自动标注来源图标（微信 / CLI / API / MCP），可选按来源自动追加标签；支持按标签导出 Markdown / JSON，并可在设置页修改密码、退出其他设备会话。

## 截图

以下截图来自本地运行的演示数据（一位旅行作家为巴尔干主题书籍整理的资料笔记，中英文混写；部分界面细节截图拍摄于早期版本，仅供参考）。

### 随处记录

<p><img src="docs/screenshots/capture-photos.png" alt="微信发来的照片成为 memo" width="860"></p>

发给微信的照片会变成 memo，小图标标出它从哪里来。

<p><img src="docs/screenshots/capture.png" alt="带转写的微信语音 memo 和图片 memo" width="860"></p>

语音保留转写，可以在浏览器里播放。

<p><img src="docs/screenshots/capture-agents.png" alt="Claude Code（MCP）和 API Token 写入的 memo" width="860"></p>

memo 也可以来自 Claude Code（MCP）、带权限的 API Token 脚本，或者命令行 `yaf`。

### 找回来

<p><img src="docs/screenshots/search.png" alt="混合搜索「废墟」：关键词和语义命中" width="860"></p>

搜「废墟」：两条含这个词（高亮），另外两条一次都没写过这个词，但意思相近（语义分数）。

<p><img src="docs/screenshots/search-cross-language.png" alt="英文问句搜到中文 memo" width="860"></p>

向量模型是多语言的：用英文提问，也能找到回答它的中文 memo。

<p><img src="docs/screenshots/related.png" alt="memo 下的相关笔记" width="860"></p>

每条 memo 都能展开相关笔记，按相似度排序。拉丁桥和莫斯塔尔老桥就这样互相找到了对方。

### 洞察

<p><img src="docs/screenshots/insights.png" alt="带引用的 30 天洞察报告" width="860"></p>

按计划回顾你的 memo。每一条都是有证据的论断，附带日期引用，点进去就是原文。

<p><img src="docs/screenshots/insights-citation.png" alt="点击引用打开原文" width="860"></p>

点击引用，直接看原始 memo。

<p><img src="docs/screenshots/insight-plans.png" alt="洞察计划：频率、窗口、标签范围、视角、补充提示词" width="640"></p>

计划决定频率、时间窗口、标签范围、视角和模型。补充提示词用来告诉模型你是谁、想看什么。

### 隐私视图、主题与移动端

<p><img src="docs/screenshots/lens-private.png" alt="隐私视图，敏感凭据被本地规则遮挡" width="640"></p>

手动标记为「隐私」的笔记会按本地规则遮挡敏感凭据，不进入语义搜索、Token 与导出，且自动取消公开与分享。

<table>
<tr>
<td width="62%"><img src="docs/screenshots/dark.png" alt="暗色主题"></td>
<td width="19%"><img src="docs/screenshots/mobile.png" alt="手机上的时间线"></td>
<td width="19%"><img src="docs/screenshots/mobile-insights.png" alt="手机上的洞察"></td>
</tr>
</table>

支持亮色、暗色、跟随系统与 3 套主题配色，桌面与移动端自适应排版。

<p><img src="docs/screenshots/settings-api.png" alt="API Token、MCP 和 CLI 接入" width="860"></p>

按权限授权、随时可撤销的 API Token，MCP 和 CLI 接入命令可直接复制。

<sub>截图中的照片来自 Wikimedia Commons：[波斯尼亚咖啡](https://commons.wikimedia.org/wiki/File:Bosnian_coffee_serving_on_a_outdoor_table_in_Blagaj-bs.jpg)，作者 Minja Klarić（CC BY-SA 4.0）；[拉丁桥](https://commons.wikimedia.org/wiki/File:Sarajevo_Lateinerbr%C3%BCcke_1.JPG)和[巴什察尔希亚](https://commons.wikimedia.org/wiki/File:Sarajevo_%E2%80%93_Ba%C5%A1%C4%8Dar%C5%A1ija_View_from_Zlati%C5%A1te_1.jpg)，作者 Julian Nyča（CC BY-SA 3.0）；[克鲁亚的菠菜 burek](https://commons.wikimedia.org/wiki/File:Spinach_burek_in_Kruja.jpg)，作者 Arianit（CC BY-SA 4.0）。截图本身不属于 AGPL 授权的代码。</sub>

## 技术栈

- **运行时**：Cloudflare Workers（Hono 路由）+ Static Assets（React SPA），单个 Worker 统一部署；启动时通过 `d1_migrations` 自动按事务应用未执行的 D1 迁移
- **存储**：D1（SQLite + FTS5）、Vectorize（1024 维 cosine 向量）、R2（图片 / 语音附件，可选）、Durable Objects（微信长轮询）
- **AI**：Workers AI（`@cf/baai/bge-m3` 向量、`@cf/qwen/qwen3.8-27b` 等可选洞察模型、`@cf/qwen/qwen3.8-27b` 图片描述）或 Claude（用户自带 key），经 AI Gateway；Workflows 负责补算向量与洞察生成，Cron 每 15 分钟检查到期洞察计划并补算缺失向量
- **前端与编辑**：React 19 + Vite（`@cloudflare/vite-plugin`，本地开发运行在 `workerd` 中）+ CodeMirror 6
- **Markdown 渲染**：marked（GFM）+ highlight.js + Mermaid + gemoji + DOMPurify 净化

## 本地开发

```bash
npm install
npm run db:migrate:local   # 初始化本地 D1（首次请求也会自动补齐迁移）
echo "ENCRYPTION_KEY=$(openssl rand -base64 32)" >> .dev.vars
# AI 和 Vectorize 没有本地模拟，本地开发也会调用线上服务（需要 wrangler login）
npm run dev                # http://localhost:5173
```

第一次打开会进入「创建管理员账号」页面。

## 安装到 Cloudflare

**方式一：让 AI Agent 帮你安装**（Claude Code、Codex 等）。在 agent 中打开一个空文件夹，发送：

> 阅读 https://raw.githubusercontent.com/ifooling/yaf/main/docs/AGENT-INSTALL.md ，帮我安装 yaf。

agent 会检查环境、引导你登录 Cloudflare、创建数据库和搜索索引、设置 secret、部署，最后把访问地址交给你。详见 [docs/AGENT-INSTALL.md](docs/AGENT-INSTALL.md)。

**方式二：手动安装。** 建议在自己的 `deploy` 分支上维护个人 `database_id`（如果你直接通过 Cloudflare Workers Builds 连接自己的 fork 仓库，也可在分支中配置对应的 `database_id`）：

```bash
git checkout -b deploy $(git tag --sort=-v:refname | head -1)   # 最新发布版
npx wrangler login
npx wrangler d1 create yaf-db          # 把返回的 database_id 填到 wrangler.jsonc
npx wrangler vectorize create yaf-memos --dimensions=1024 --metric=cosine
npx wrangler vectorize create-metadata-index yaf-memos --propertyName=userId --type=string
npx wrangler secret put SETUP_TOKEN    # 推荐：防止部署后被他人抢先注册 admin
openssl rand -base64 32 | npx wrangler secret put ENCRYPTION_KEY   # 加密 Claude API key、微信 bot_token
npx wrangler r2 bucket create yaf-media   # 图片 / 语音原文件（网页上传与微信都用它；需先在控制台开通 R2；不用的话删掉 wrangler.jsonc 里的 r2_buckets）
npm run db:migrate:remote              # 可选：Worker 首次请求时也会自动按事务执行迁移
npm run deploy                         # 没有 database_id 或存在未应用迁移时会提示检查
```

设置了 `SETUP_TOKEN` 后，初始化页面需要填写这个口令。管理员创建完成后，`/api/auth/setup` 将永久失效。

### AI 用量圆环（可选）

侧栏右下角显示今天（UTC）整个账户的 Workers AI neurons 用量（免费套餐每天 10,000）。只有 admin 能看到；未配置时自动隐藏。

1. 找到你的账户 ID（32 位十六进制字符串），任选一种：
   - 命令行运行 `npx wrangler whoami`，表格里的 Account ID 即是；
   - 打开 Cloudflare 控制台首页（Account Home），点账户名旁边的「⋯」→ Copy account ID；
   - 进入 Workers & Pages，右侧栏的 Account details 里有 Account ID。

   如果你使用付费套餐，再运行 `npx wrangler secret put AI_PLAN` 并输入 `paid`（仅影响卡片上的套餐文案）。
2. 创建一个只有 **Account Analytics: Read** 权限的 API Token。打开下面链接，权限与名称会自动填好；在「Account Resources」选择你的账户并创建：
   https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22account_analytics%22%2C%22type%22%3A%22read%22%7D%5D&name=yaf-analytics
   如果没有自动填好：进入 API Tokens 页面 → Create Token → Create Custom Token → 权限选 Account / Account Analytics / Read。
3. 将账户 ID 和 Token 设为 secret 后重新部署：
   ```bash
   npx wrangler secret put CF_ACCOUNT_ID
   npx wrangler secret put CF_ANALYTICS_TOKEN
   npm run deploy
   ```
   本地开发时，将 `CF_ACCOUNT_ID=...` 和 `CF_ANALYTICS_TOKEN=...` 写入 `.dev.vars`（已被 git 忽略）。请勿把账户 ID 或 Token 写进 `wrangler.jsonc`。

用量按 `modelId` 归类为 **向量 / 图片描述 / 洞察**，其余模型计入「其他」；接口结果缓存 5 分钟。

## MCP

在「设置 › API Token」新建 Token 后：

```bash
claude mcp add --transport http yaf https://<你的域名>/mcp --header "Authorization: Bearer <Token>"
```

内置工具：`search_memos`（混合检索）、`get_memo`、`add_memo`、`get_related`、`list_tags`、`list_insights`。

## CLI

```bash
npm install -g yaf-cli          # 或在仓库中构建：npm run cli:build && node packages/cli/dist/index.js（详见 packages/cli/README.md）
yaf login --host https://<你的域名>   # 浏览器确认后自动保存 Token 到 ~/.config/yaf/；省略 --host 时会提示输入
echo "想法 #inbox" | yaf add
yaf search 关键词 --tag inbox
yaf tags
yaf export --tag inbox --format md -o inbox.md
```

## 项目结构

```text
worker/              # 后端 API（Hono + Cloudflare Workers）
  index.ts           # 入口：先执行 ensureSchema，再分发 /api/* 与 /mcp 及 Cron
  migrate.ts         # 运行时 D1 自动迁移（切分单条语句并按事务 batch 执行）
  auth.ts            # 管理员初始化、登录、会话、改密与鉴权中间件（Cookie / Bearer + scope）
  memos.ts           # memo REST 接口、视图、统计、导出
  memo-service.ts    # memo 读写核心逻辑（REST 与 MCP 共用）
  privacy.ts         # 手动隐私笔记的本地逐行遮挡与下线/撤回分享逻辑
  lenses.ts          # 视图定义（隐私视图）
  sharing.ts         # 公开笔记、加密分享链接、密码解锁与免登录公开接口
  tokens.ts          # API Token 管理与 CLI 设备码登录
  auto-tags.ts       # 按来源自动加标签
  mcp.ts             # Streamable HTTP MCP 服务器
  search.ts          # 混合检索（FTS5 + Vectorize RRF）、相关笔记、索引状态
  index-workflow.ts  # 存量 memo 补算/重建向量的 Workflow
  insights.ts        # 洞察计划、报告接口与 Cron 调度
  insight-engine.ts / insight-workflow.ts # 洞察生成流水线（取材料、聚类、总结、校验引用）
  usage.ts           # 今日 Workers AI neurons 用量查询
  wechat/            # 微信 ClawBot：protocol.ts、bridge.ts（WechatBridge DO）、media.ts、routes.ts
shared/              # 前后端共用：tags.ts（标签提取）、segment.ts（中文切词）、ai-models.ts
scripts/             # gen-migrations.mjs（打包迁移清单）、preflight.mjs（部署前检查）
packages/cli/        # yaf 命令行工具（MIT）
src/                 # React 前端（CodeMirror 6、Markdown/Mermaid/Emoji 渲染、主题配色等）
migrations/          # D1 增量 SQL 迁移文件
```

## API

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/api/auth/status` | 是否需要初始化管理员 |
| POST | `/api/auth/setup` | 创建管理员（仅在无用户时可用） |
| POST | `/api/auth/login` / `/api/auth/logout` | 登录 / 登出 |
| GET | `/api/auth/me` | 当前用户信息 |
| POST | `/api/auth/password` | 修改密码（仅网页会话） |
| GET / POST | `/api/auth/sessions`、`/api/auth/sessions/revoke-others` | 会话数 / 退出其他设备 |
| GET | `/api/memos?q=&tag=&lens=&cursor=&mode=&sort=` | 列表 / 按标签或视图筛选（游标分页）；带 `q` 时为混合检索（`mode=hybrid\|keyword\|semantic`，`sort=relevance\|time`） |
| GET | `/api/memos/:id` | 获取单条 memo |
| GET | `/api/memos/:id/raw` | 获取单条 memo 原始未遮挡正文（仅网页会话） |
| PUT | `/api/memos/:id/labels/:label` | 切换手动视图标记（如 `private`，仅网页会话） |
| GET | `/api/lenses` | 各视图计数（当前含「隐私」视图） |
| GET | `/api/memos/:id/related` | 相关笔记 |
| POST / PATCH / DELETE | `/api/memos[/:id]` | 新增 / 编辑 / 删除 memo（带图片时用 `multipart/form-data`：`content` + 若干 `images`） |
| PATCH | `/api/memos/:id/visibility` | 设置单条笔记为公开 / 仅自己 |
| GET / POST | `/api/memos/:id/shares` | 该 memo 的分享链接列表 / 新建（可选密码、有效期） |
| GET / PATCH / DELETE | `/api/shares`、`/api/shares/:id` | 全部分享列表 / 修改密码或有效期 / 撤回 |
| GET / PUT | `/api/settings/public` | 公开主页设置（标题、简介、开关；修改仅 admin） |
| GET / PUT | `/api/settings/default-visibility` | 新建笔记默认可见性（仅网页与 CLI 生效） |
| GET | `/api/public/site`、`/api/public/explore` | 公开主页信息 / 公开时间线（无需登录） |
| GET | `/api/public/memos/:id` | 单条公开笔记（无需登录） |
| GET / POST | `/api/public/shares/:token`、`.../unlock`、`.../lock` | 分享页状态 / 密码解锁 / 锁定 |
| GET | `/api/public/attachments/:id` | 公开或已解锁分享内的附件 |
| GET / POST | `/api/search/status`、`/api/search/reindex` | 语义索引状态 / 补算（`{full:true}` 重建） |
| GET | `/api/tags` | 标签及计数 |
| GET | `/api/stats?tz=` | 统计与 16 周热力图 |
| GET | `/api/usage/ai` | 今日 Workers AI neurons 用量（admin；未配置时返回 `usage: null`） |
| GET | `/api/export?tag=&format=md\|json` | 导出 Markdown / JSON |
| GET / POST / DELETE | `/api/tokens[/:id]` | API Token 列表 / 新建（明文仅展示一次）/ 撤销（仅网页会话） |
| POST | `/api/device/code`、`/api/device/token` | CLI 设备码登录：发起 / 轮询 |
| GET / POST | `/api/device/:userCode` | 网页端查看 / 批准设备登录 |
| GET / POST / PATCH / DELETE | `/api/insights/plans[/:id]` | 洞察计划管理 |
| POST | `/api/insights/plans/:id/run` | 立即生成洞察报告 |
| GET / DELETE | `/api/insights`、`/api/insights/:id` | 洞察报告列表（含未读数）/ 详情 / 删除 |
| POST | `/api/insights/:id/feedback`、`/api/insights/:id/save` | 报告反馈 / 存为 memo |
| GET / PUT | `/api/settings/ai` | Workers AI 洞察模型与 Claude API Key 设置 |
| GET / PUT | `/api/settings/auto-tags` | 按来源（CLI / API / MCP）自动加标签 |
| GET / DELETE | `/api/wechat` | 微信连接状态 / 解绑 |
| POST / GET | `/api/wechat/qrcode`、`/api/wechat/qrcode/status` | 获取二维码 / 轮询扫码状态 |
| POST / PATCH | `/api/wechat/qrcode/verify`、`/api/wechat/rules` | 提交验证码 / 收录规则 |
| GET / DELETE | `/api/attachments/:id` | 附件文件（校验归属）/ 删除单张附件 |
| GET / PUT | `/api/settings/uploads` | 网页上传图片时是否自动生成描述 |
| POST | `/mcp` | MCP 服务器（Streamable HTTP，需 Bearer Token） |

除 Token 管理、修改密码、查看原始隐私内容、分享管理、公开主页设置等仅限网页会话的接口外，`/api/*` 均支持 `Authorization: Bearer yaf_pat_…`，按 scope 校验：`memos:read`、`memos:write`、`export`、`insights:read`。

## 升级

因为 `v1.0.0` 内置了运行时自动迁移，升级只需合并新版本并重新部署；也可以让 AI agent 阅读 [docs/AGENT-UPGRADE.md](docs/AGENT-UPGRADE.md) 完成备份检查、合并与部署。

> **从 `v0.4.x` 升级到 `v1.0.0` 注意**：迁移 `0010_drop_judge.sql` 会删除已废弃的 `memo_labels` 表和 `memos.judged_rev` 列。如需保留回滚到 `v0.4.x` 的能力，请先记录 Cloudflare D1 Time Travel 恢复点。详见 [CHANGELOG.md](CHANGELOG.md)。

## 版本历史

| 标签 | 内容 |
| --- | --- |
| [`v1.0.0`](https://github.com/ifooling/yaf/tree/v1.0.0) | 全站视觉重设计与 3 套配色、CodeMirror 6 编辑器与 Emoji/Mermaid/Callout/代码复制/任务框直勾/长笔记折叠、公开笔记与加密分享链接、手动隐私标记（移除 AI 自动判定与待办视图）、运行时自动 D1 迁移 |
| [`v0.4.1`](https://github.com/ifooling/yaf/tree/v0.4.1) | 可选 Workers AI 洞察模型与废弃提醒、Markdown 洞察报告、摘抄引用块 |
| [`v0.4.0`](https://github.com/ifooling/yaf/tree/v0.4.0) | AI 用量圆环、部署前检查、agent 安装 / 升级指引 |
| [`v0.3.0`](https://github.com/ifooling/yaf/tree/v0.3.0) | 视图（待办 / 隐私）和隐私 memo 遮挡 |
| [`v0.2.0`](https://github.com/ifooling/yaf/tree/v0.2.0) | AI 原生：混合检索、相关笔记、洞察、MCP、API Token、CLI、微信收录 |
| [`v0.1.0`](https://github.com/ifooling/yaf/tree/v0.1.0) | 最初的简单版：memo、Markdown、标签、关键词搜索、导出、主题、热力图。没有 AI、API 和微信 |

每个版本的详细变更与升级说明见 [CHANGELOG.md](CHANGELOG.md)。

## 社区

yaf 的分享与讨论发生在 [LINUX DO](https://linux.do) 社区，感谢佬友们的反馈。

## 许可证

- 主项目：[GNU AGPL-3.0](LICENSE)，适用于本仓库的所有版本（包括没有 LICENSE 文件的早期提交）。
  - 可以自由使用、修改、fork、自部署，包括商业用途。
  - 再分发修改版，或者通过网络向他人提供修改版服务时，必须以同样的许可证公开完整源码，并标明修改了什么。
  - 本仓库（<https://github.com/ifooling/yaf>）基于原项目 [uxgnod/yaf](https://github.com/uxgnod/yaf) 二次开发，按 AGPL-3.0 保留原始版权声明并公开全部改动（改动记录见 [CHANGELOG.md](CHANGELOG.md)）。继续二次分发或部署时，请保留原始版权与来源声明，并将界面上的「源码」链接指向对应的源码仓库。
- 名称和图标：不随代码授权，修改版和托管服务请遵守 [TRADEMARKS.md](TRADEMARKS.md)。
- 命令行工具 `packages/cli/`：[MIT](packages/cli/LICENSE)。
- 第三方代码和依赖：见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
- 参与贡献：见 [CONTRIBUTING.md](CONTRIBUTING.md)。

Copyright © 2026 uxgnod · Modified by ifooling
