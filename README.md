# yaf — Yet Another Flomo

English · [中文](README.zh-CN.md)

**yaf is an open-source, self-hosted clone of [flomo](https://flomoapp.com)**, the quick-capture memo app. It runs on Cloudflare's free tier and pairs a modern Markdown writing experience with public notes, password-protected sharing, manual privacy protection, and AI-native search & insights.

<p align="center"><img src="docs/screenshots/hero.png" alt="yaf: nested tags, heatmap, Markdown editor, and notes in Chinese and English" width="860"></p>

> **Current release: `v1.0.0`** (an evolved fork based on [uxgnod/yaf](https://github.com/uxgnod/yaf)). Read [CHANGELOG.md](CHANGELOG.md) before upgrading. If you prefer the original minimal version without AI, use the [`v0.1.0`](https://github.com/ifooling/yaf/tree/v0.1.0) tag.

- **Open source & self-hosted**: licensed under [AGPL-3.0](LICENSE). Your data stays in your own Cloudflare account, and a single Worker serves both the API and the React web app.
- **Runs on the Cloudflare free plan**: Workers, D1, Vectorize, Workers AI, Workflows, Durable Objects, and AI Gateway all have free tiers. Only R2 (used for WeChat images and voice attachments) requires enabling in the dashboard; everything else works without it.
- **Polished writing & reading experience**: CodeMirror 6 editor, direct interactive task checkboxes, `:emoji:` shortcodes, theme-aware Mermaid diagrams, Obsidian-style Callouts, syntax-highlighted code blocks with one-click copy, auto-collapsing long memos, plus 3 color palettes (`sage` / `indigo` / `clay`) and light / dark / system themes.
- **Public sharing meets privacy**: publish individual memos to `/explore` or create expiring, password-protected share links (`/s/:token`); manually mark sensitive memos as private with deterministic local masking that keeps them out of vectors, tokens, exports, and public/shared pages.
- **AI-native**:
  - **Hybrid search**: combines keywords and multilingual semantic embeddings to find memos expressing the same idea in different words, with "related notes" for every memo.
  - **Scheduled insights**: reviews your memos on a schedule to surface recurring themes, new connections, and open questions, with every point linked to source memos.
  - **Open ecosystem**: built-in MCP server (`/mcp`), scoped API tokens, the `yaf` CLI, and Markdown/JSON export make your notes accessible to Claude Code and any other AI workflow.
- **Zero-ops automatic migrations**: the Worker automatically applies pending D1 SQL migrations transactionally on first request or cron—upgrading only requires syncing code and deploying.

## Contents

- [Highlights in v1.0.0](#highlights-in-v100)
- [Features](#features)
- [Screenshots](#screenshots)
- [Tech stack](#tech-stack)
- [Local development](#local-development)
- [Install on Cloudflare](#install-on-cloudflare)
  - [AI usage ring (optional)](#ai-usage-ring-optional)
- [MCP](#mcp)
- [CLI](#cli)
- [Project layout](#project-layout)
- [API](#api)
- [Upgrading](#upgrading)
- [Versions](#versions)
- [Community](#community)
- [License](#license)

## Highlights in v1.0.0

- **Redesigned visual system & palettes**: unified sans-serif headings (reserving serif typography for excerpt quotes), custom icon set, a sidebar "漫游" (Explore) shortcut to `/explore`, and 3 color palettes (**松烟素笺 `sage` / 青岚靛墨 `indigo` / 陶釉暖茶 `clay`**) alongside light / dark / system modes.
- **CodeMirror 6 editor & rich Markdown**: Markdown highlighting, `#tag` and `:emoji:` shortcode autocompletion, list continuation, `⌘/Ctrl+B/I/K` shortcuts with OS-aware hints; direct click-to-toggle task checkboxes with auto-save, `gemoji` shortcodes, lazy-loaded theme-aware `mermaid` diagrams, Obsidian-style `> [!note]` callouts (with Chinese aliases), syntax-highlighted fenced code blocks with one-click copy, zebra-striped tables, auto-collapsing long memos, and custom confirmation dialogs.
- **Public notes & encrypted share links**: public timeline at `/explore`, single-memo public pages at `/m/:id`, share links at `/s/:token` with optional password, expiry, view counter, instant revoke, and brute-force lockout, plus default visibility preferences in Settings › 分享与公开.
- **Manual privacy mode**: removed Workers AI (`clef-flash`) auto-classification and the todo lens to eliminate extra AI consumption and misclassifications; kept the private lens with manual toggling and local line-by-line masking that automatically unpublishes and revokes all shares when enabled.
- **Automatic runtime D1 migrations**: automatically checks `d1_migrations` and executes pending `migrations/*.sql` statement-by-statement in a `batch()` transaction on cold start/cron, fully idempotent with `wrangler d1 migrations apply`.

## Features

### Writing, Editing & Reading
- **CodeMirror 6 editor**: Markdown syntax highlighting, `#tag` and `:emoji:` autocompletion, automatic list continuation, `⌘/Ctrl+B` (bold), `⌘/Ctrl+I` (italic), `⌘/Ctrl+K` (inline code), `⌘/Ctrl+Enter` (submit), and `Esc` (cancel), with platform-aware shortcut hints.
- **Image attachments**: pick files from the toolbar, paste a screenshot, or drop files onto the editor — each image is inserted at the cursor as Markdown (`![图片](/api/attachments/…)`), so it lives **inside the note body** instead of being appended below it. Files upload with the note on save (≤ 8 MB each, ≤ 24 MB per submission, ≤ 9 per memo); click an inline image for a lightbox, delete its Markdown line to delete the image. WeChat attachments still render as a thumbnail strip under the body. Optional auto-descriptions (Settings › 洞察与搜索 › 图片附件) feed the keyword and semantic indexes.
- **Rich Markdown rendering**:
  - **Interactive task lists**: click checkboxes directly on private memo cards to toggle `[ ]` / `[x]` and auto-save back to Markdown;
  - **Emoji shortcodes**: standard GitHub shortcodes via `gemoji` (e.g., `:tent:`, `:+1:`);
  - **Mermaid diagrams**: ` ```mermaid ` blocks render lazily and re-render automatically when switching themes;
  - **Callouts**: Obsidian-style `> [!note]`, `> [!tip]`, `> [!warning]`, etc., including Chinese aliases (`> [!注意]`, `> [!提示]`);
  - **Code blocks**: syntax highlighting via `highlight.js`, language badges, and a one-click copy button;
  - **Two-tier quotes**: plain blockquotes render with a clean accent bar; quotes ending with `— source` / `—— source` render as serif excerpts with a hanging quote mark;
  - **Tables & long memos**: zebra-striped Markdown tables; memos taller than ~15 lines auto-collapse with smooth expand/collapse controls; custom confirmation dialogs replace native browser alerts.
- **Tags & heatmap**: automatically extracts `#tags` including nested `#a/b/c` (ignoring code blocks and `# headings`); filter by parent tag to include children; sidebar stats and a 16-week activity heatmap.
- **Themes & palettes**: light / dark / system modes paired with 3 color palettes (`sage` / `indigo` / `clay`).

### Public Notes, Sharing & Privacy
- **Public notes & Explore**: mark a memo as public to display it on `/explore` and `/m/:id` without requiring login, reachable from the sidebar "漫游" entry.
- **Share links**: create multiple links (`/s/:token`) per memo with an optional 6–64 character password, 1/7/30-day or permanent expiry, view count, password reset, and instant revoke. Password unlocks persist for 12 hours per browser; 8 failed attempts lock that link + IP for 15 minutes.
- **Default visibility**: choose private or public as the default for new notes from the web app and CLI in Settings › 分享与公开; MCP, WeChat, and saved insights always stay private.
- **Manual privacy marking**: flag memos containing credentials or sensitive data as private to group them under the Private lens. Deterministic local rules mask sensitive values with `••••` (preserving plain headings and tag-only lines for search), remove them from semantic vectors, API tokens, and exports, and immediately unpublish them while revoking all active share links.

### AI-Native Search & Insights
- **Hybrid search & related notes**: combines keywords (D1 FTS5 + Chinese word segmentation) and multilingual semantics (Workers AI `bge-m3` + Vectorize), merged with RRF; `⌘/Ctrl+K` quick search, match badges, keyword highlighting, and similarity-ranked related notes under every memo.
- **Scheduled insights**: daily / weekly / monthly / custom cron reviews summarizing recurring themes, new connections, open items, and questions worth asking, formatted in Markdown with clickable citations back to source memos. Objective counts (tag frequencies, unchecked tasks) are computed in code before prompting. Supports selectable Workers AI models or bring-your-own Claude API key, feedback, and saving reports as memos.
- **AI usage ring (optional)**: displays today's (UTC) account-wide Workers AI neuron consumption and per-feature breakdown for admins.

### Multi-Channel Capture & Integrations
- **WeChat capture (experimental, unofficial protocol)**: scan a QR code to link WeChat ClawBot; text, images, and voice messages become memos with an "已记录" confirmation reply. Images show thumbnails; voice messages retain transcripts and play directly in the browser.
- **MCP / API Tokens / CLI**: Streamable HTTP MCP server at `/mcp`, revocable scoped API tokens (`memos:read`, `memos:write`, `export`, `insights:read`), and the `yaf` CLI with browser device-code login.
- **Source badges & export**: every memo displays its source icon (WeChat / CLI / API / MCP) with optional per-source automatic tags; export to Markdown or JSON (optionally filtered by tag), plus password management and remote session revocation.

## Screenshots

Every screenshot comes from a locally running yaf instance with demo data (notes of a travel writer researching a book on the Balkans in Chinese and English; some UI screenshots were captured on earlier versions for reference).

### Capture from anywhere

<p><img src="docs/screenshots/capture-photos.png" alt="WeChat photos attached to memos" width="860"></p>

Photos you send to WeChat become memos. The small icon marks the source.

<p><img src="docs/screenshots/capture.png" alt="A WeChat voice memo with transcript, and an image memo" width="860"></p>

Voice messages keep their transcript and play in the browser.

<p><img src="docs/screenshots/capture-agents.png" alt="Memos written by Claude Code (MCP) and by an API token" width="860"></p>

Memos can also come from Claude Code over MCP, from scripts through a scoped API token, or from the `yaf` CLI.

### Find it again

<p><img src="docs/screenshots/search.png" alt="Hybrid search for 废墟 (ruins): keyword and semantic matches" width="860"></p>

Searching "废墟" (ruins) finds two memos that contain the word (highlighted) and two that never use it but mean the same thing (semantic score).

<p><img src="docs/screenshots/search-cross-language.png" alt="An English question finds Chinese memos" width="860"></p>

The embedding model is multilingual: an English question finds the Chinese memos that answer it.

<p><img src="docs/screenshots/related.png" alt="Related notes under a memo" width="860"></p>

Every memo can show related notes, ranked by similarity. Here the Latin Bridge and the Mostar bridge find each other.

### Insights

<p><img src="docs/screenshots/insights.png" alt="A 30-day insight report with citations" width="860"></p>

A scheduled review of your memos. Each point is a claim backed by evidence, with dated citations that link to the source memos.

<p><img src="docs/screenshots/insights-citation.png" alt="Clicking a citation opens the source memo" width="860"></p>

Click a citation to read the original memo.

<p><img src="docs/screenshots/insight-plans.png" alt="Insight plan: schedule, window, tag scope, perspective, extra prompt" width="640"></p>

A plan sets the schedule, time window, tag scope, perspective, and model. The extra prompt tells the model who you are and what to look for.

### Private lens, themes & mobile

<p><img src="docs/screenshots/lens-private.png" alt="Private lens with masked credentials" width="640"></p>

Manually marked private memos have credentials masked locally and are excluded from semantic search, tokens, exports, and public/shared pages.

<table>
<tr>
<td width="62%"><img src="docs/screenshots/dark.png" alt="Dark theme"></td>
<td width="19%"><img src="docs/screenshots/mobile.png" alt="Mobile timeline"></td>
<td width="19%"><img src="docs/screenshots/mobile-insights.png" alt="Mobile insights"></td>
</tr>
</table>

Light, dark, or system theme with 3 color palettes, and a layout adapted for phones.

<p><img src="docs/screenshots/settings-api.png" alt="API tokens, MCP and CLI setup" width="860"></p>

Scoped, revocable API tokens, with copy-paste setup commands for MCP and the CLI.

<sub>Photos in the screenshots are from Wikimedia Commons: [Bosnian coffee](https://commons.wikimedia.org/wiki/File:Bosnian_coffee_serving_on_a_outdoor_table_in_Blagaj-bs.jpg) by Minja Klarić (CC BY-SA 4.0), [Latin Bridge](https://commons.wikimedia.org/wiki/File:Sarajevo_Lateinerbr%C3%BCcke_1.JPG) and [Baščaršija](https://commons.wikimedia.org/wiki/File:Sarajevo_%E2%80%93_Ba%C5%A1%C4%8Dar%C5%A1ija_View_from_Zlati%C5%A1te_1.jpg) by Julian Nyča (CC BY-SA 3.0), [Spinach burek in Kruja](https://commons.wikimedia.org/wiki/File:Spinach_burek_in_Kruja.jpg) by Arianit (CC BY-SA 4.0). The screenshots themselves are not part of the AGPL-licensed code.</sub>

## Tech stack

- **Runtime**: Cloudflare Workers (Hono) + Static Assets (React SPA), deployed as a single Worker with automatic transactional D1 schema migrations via `d1_migrations`
- **Storage**: D1 (SQLite + FTS5), Vectorize (1024-dim cosine embeddings), R2 (image and voice attachments, optional), Durable Objects (WeChat long polling)
- **AI**: Workers AI (`@cf/baai/bge-m3` embeddings, `@cf/qwen/qwen3.8-27b` or selectable models for insights, `@cf/qwen/qwen3.8-27b` image descriptions) or Claude (bring your own key), routed through AI Gateway; Workflows handle re-indexing and insight generation; a Cron trigger runs every 15 minutes for due plans and missing embeddings
- **Frontend & Editor**: React 19 + Vite (`@cloudflare/vite-plugin`, running inside `workerd` during local dev) + CodeMirror 6
- **Markdown**: marked (GFM) + highlight.js + Mermaid + gemoji + DOMPurify

## Local development

```bash
npm install
npm run db:migrate:local   # initialize local D1 (runtime auto-migration also runs on first request)
echo "ENCRYPTION_KEY=$(openssl rand -base64 32)" >> .dev.vars
# Workers AI and Vectorize have no local emulation; local dev calls the real services (requires wrangler login)
npm run dev                # http://localhost:5173
```

The first visit opens the "create admin account" page.

## Install on Cloudflare

**Option 1: Let an AI agent do it** (Claude Code, Codex, …). Open an empty folder in your agent and say:

> Read https://raw.githubusercontent.com/ifooling/yaf/main/docs/AGENT-INSTALL.md and install yaf for me.

The agent checks your environment, walks you through Cloudflare login, creates the database and search index, sets the secrets, deploys, and hands you the URL. See [docs/AGENT-INSTALL.md](docs/AGENT-INSTALL.md).

**Option 2: By hand.** Keep your personal `database_id` on a `deploy` branch (or configure it on your fork branch if deploying via Cloudflare Workers Builds):

```bash
git checkout -b deploy $(git tag --sort=-v:refname | head -1)   # the latest release
npx wrangler login
npx wrangler d1 create yaf-db          # put the returned database_id into wrangler.jsonc
npx wrangler vectorize create yaf-memos --dimensions=1024 --metric=cosine
npx wrangler vectorize create-metadata-index yaf-memos --propertyName=userId --type=string
npx wrangler secret put SETUP_TOKEN    # recommended: stops anyone else from claiming the admin account first
openssl rand -base64 32 | npx wrangler secret put ENCRYPTION_KEY   # encrypts the Claude API key and WeChat bot token
npx wrangler r2 bucket create yaf-media   # images / voice originals (web uploads and WeChat; enable R2 in the dashboard first; or remove r2_buckets from wrangler.jsonc)
npm run db:migrate:remote              # optional: the Worker also applies pending migrations automatically on first request
npm run deploy                         # runs preflight checks (database_id & migration status)
```

With `SETUP_TOKEN` set, the setup page asks for it. Once the admin account exists, `/api/auth/setup` is permanently disabled.

### AI usage ring (optional)

The bottom-right of the sidebar shows today's (UTC) Workers AI neuron usage for the whole account (10,000 free per day). It is visible to the admin only and hidden until configured.

1. Find your account ID (a 32-character hex string), via any of:
   - run `npx wrangler whoami` (Account ID column);
   - in Cloudflare Account Home, click "⋯" next to your account name → Copy account ID;
   - open Workers & Pages and find Account ID under Account details in the right sidebar.

   If you are on a paid plan, also run `npx wrangler secret put AI_PLAN` and enter `paid` (this only changes the plan label on the card).
2. Create an API token with only **Account Analytics: Read** permission. This link pre-fills the permission and name; select your account under "Account Resources" and create it:
   https://dash.cloudflare.com/profile/api-tokens?permissionGroupKeys=%5B%7B%22key%22%3A%22account_analytics%22%2C%22type%22%3A%22read%22%7D%5D&name=yaf-analytics
   Or go to API Tokens → Create Token → Create Custom Token → Account / Account Analytics / Read.
3. Store both values as secrets and redeploy:
   ```bash
   npx wrangler secret put CF_ACCOUNT_ID
   npx wrangler secret put CF_ANALYTICS_TOKEN
   npm run deploy
   ```
   For local development, add `CF_ACCOUNT_ID=...` and `CF_ANALYTICS_TOKEN=...` to `.dev.vars` (git-ignored). Do not put account IDs or tokens into `wrangler.jsonc`.

Usage is grouped by `modelId` into **embeddings / image descriptions / insights**, with all other models counted as "other". Results are cached for 5 minutes.

## MCP

Create a token in Settings › API Token, then:

```bash
claude mcp add --transport http yaf https://<your-domain>/mcp --header "Authorization: Bearer <token>"
```

Tools: `search_memos` (hybrid search), `get_memo`, `add_memo`, `get_related`, `list_tags`, `list_insights`.

## CLI

```bash
npm install -g yaf-cli          # or from the repo: npm run cli:build && node packages/cli/dist/index.js (see packages/cli/README.md)
yaf login --host https://<your-domain>   # confirm in the browser; saves token to ~/.config/yaf/
echo "idea #inbox" | yaf add
yaf search keyword --tag inbox
yaf tags
yaf export --tag inbox --format md -o inbox.md
```

## Project layout

```text
worker/              # API (Hono + Cloudflare Workers)
  index.ts           # entry: runs ensureSchema, then dispatches /api/*, /mcp, and Cron
  migrate.ts         # automatic runtime D1 migration runner (statement splitting + batch transaction)
  auth.ts            # admin setup, login, sessions, password; auth middleware (cookie or Bearer + scope)
  memos.ts           # memo REST API, lenses, stats, export
  memo-service.ts    # memo read/write logic shared by REST and MCP
  privacy.ts         # local line-by-line masking & unpublish/revoke logic for manual private memos
  lenses.ts          # lens definitions (private lens)
  sharing.ts         # public notes, share links, password unlock, and unauthenticated public API
  tokens.ts          # API tokens and CLI device-code login
  auto-tags.ts       # per-source automatic tags
  mcp.ts             # Streamable HTTP MCP server
  search.ts          # hybrid search (FTS5 + Vectorize RRF), related notes, index status
  index-workflow.ts  # Workflow that backfills/rebuilds embeddings
  insights.ts        # insight plans, report API, cron scheduling
  insight-engine.ts / insight-workflow.ts # insight generation pipeline (gather, cluster, summarize, verify citations)
  usage.ts           # today's Workers AI neuron usage analytics
  wechat/            # WeChat ClawBot: protocol.ts, bridge.ts (WechatBridge DO), media.ts, routes.ts
shared/              # shared by frontend and backend: tags.ts, segment.ts, ai-models.ts
scripts/             # gen-migrations.mjs (migration manifest builder), preflight.mjs (deploy checks)
packages/cli/        # the yaf command-line tool (MIT)
src/                 # React frontend (CodeMirror 6, Markdown/Mermaid/Emoji rendering, themes & palettes)
migrations/          # incremental D1 SQL schema migrations
```

## API

| Method | Path | Description |
| --- | --- | --- |
| GET | `/api/auth/status` | Whether admin setup is needed |
| POST | `/api/auth/setup` | Create the admin (only when there are no users) |
| POST | `/api/auth/login` / `/api/auth/logout` | Log in / out |
| GET | `/api/auth/me` | Current user |
| POST | `/api/auth/password` | Change password (web session only) |
| GET / POST | `/api/auth/sessions`, `/api/auth/sessions/revoke-others` | Session count / sign out other devices |
| GET | `/api/memos?q=&tag=&lens=&cursor=&mode=&sort=` | List / filter by tag or lens (cursor pagination); with `q`, runs hybrid search (`mode=hybrid\|keyword\|semantic`, `sort=relevance\|time`) |
| GET | `/api/memos/:id` | A single memo |
| GET | `/api/memos/:id/raw` | Raw unmasked memo content (web session only) |
| PUT | `/api/memos/:id/labels/:label` | Toggle manual lens flag (e.g. `private`, web session only) |
| GET | `/api/lenses` | Lens counts (currently `private`) |
| GET | `/api/memos/:id/related` | Related notes |
| POST / PATCH / DELETE | `/api/memos[/:id]` | Create / update / delete (use `multipart/form-data` with `content` and multiple `images` to attach pictures) |
| PATCH | `/api/memos/:id/visibility` | Make public / private |
| GET / POST | `/api/memos/:id/shares` | List / create share links (optional password and expiry) |
| GET / PATCH / DELETE | `/api/shares`, `/api/shares/:id` | All shares / change password or expiry / revoke |
| GET / PUT | `/api/settings/public` | Public page settings (title, description, enabled; admin-only writes) |
| GET / PUT | `/api/settings/default-visibility` | Default visibility for new notes (web and CLI only) |
| GET | `/api/public/site`, `/api/public/explore` | Public site info / public timeline (no login) |
| GET | `/api/public/memos/:id` | Single public memo (no login) |
| GET / POST | `/api/public/shares/:token`, `.../unlock`, `.../lock` | Share state / password unlock / lock |
| GET | `/api/public/attachments/:id` | Attachments for public notes or unlocked shares |
| GET / POST | `/api/search/status`, `/api/search/reindex` | Index status / backfill (`{full:true}` rebuilds) |
| GET | `/api/tags` | Tags with counts |
| GET | `/api/stats?tz=` | Stats and 16-week heatmap |
| GET | `/api/usage/ai` | Today's Workers AI neuron usage (admin; `usage: null` when unconfigured) |
| GET | `/api/export?tag=&format=md\|json` | Export Markdown / JSON |
| GET / POST / DELETE | `/api/tokens[/:id]` | List / create (plaintext shown once) / revoke API tokens (web session only) |
| POST | `/api/device/code`, `/api/device/token` | CLI device-code login: start / poll |
| GET / POST | `/api/device/:userCode` | View / approve a device login in the web app |
| GET / POST / PATCH / DELETE | `/api/insights/plans[/:id]` | Insight plans |
| POST | `/api/insights/plans/:id/run` | Generate an insight report now |
| GET / DELETE | `/api/insights`, `/api/insights/:id` | Reports (with unread count) / detail / delete |
| POST | `/api/insights/:id/feedback`, `/api/insights/:id/save` | Feedback / save as memo |
| GET / PUT | `/api/settings/ai` | Workers AI insight model and Claude API key settings |
| GET / PUT | `/api/settings/auto-tags` | Automatic tags per source (CLI / API / MCP) |
| GET / DELETE | `/api/wechat` | WeChat connection status / unbind |
| POST / GET | `/api/wechat/qrcode`, `/api/wechat/qrcode/status` | Get a QR code / poll scan status (long polling) |
| POST / PATCH | `/api/wechat/qrcode/verify`, `/api/wechat/rules` | Submit verification code / capture rules |
| GET / DELETE | `/api/attachments/:id` | Attachment file (ownership checked) / delete a single attachment |
| GET / PUT | `/api/settings/uploads` | Whether web uploads auto-generate image descriptions |
| POST | `/mcp` | MCP server (Streamable HTTP), Bearer token required |

Except for web-session-only endpoints (token management, password changes, raw private content, share management, public-page settings), `/api/*` accepts `Authorization: Bearer yaf_pat_…` checked against scopes: `memos:read`, `memos:write`, `export`, `insights:read`.

## Upgrading

Because `v1.0.0` runs pending D1 migrations automatically at runtime, upgrading only requires pulling the new release and redeploying. You can also ask an AI agent to follow [docs/AGENT-UPGRADE.md](docs/AGENT-UPGRADE.md) for guided backups and deployment.

> **Upgrading from `v0.4.x` to `v1.0.0`**: migration `0010_drop_judge.sql` drops the deprecated `memo_labels` table and `memos.judged_rev` column. Record a Cloudflare D1 Time Travel restore point beforehand if you need the ability to roll back to `v0.4.x`. See [CHANGELOG.md](CHANGELOG.md) for details.

## Versions

| Tag | Contents |
| --- | --- |
| [`v1.0.0`](https://github.com/ifooling/yaf/tree/v1.0.0) | Full UI redesign & 3 color palettes, CodeMirror 6 editor with Emoji/Mermaid/Callouts/code copy/direct task toggling/long memo folding, public notes & password-protected share links, manual privacy mode (AI judge & todo lens removed), automatic runtime D1 migrations |
| [`v0.4.1`](https://github.com/ifooling/yaf/tree/v0.4.1) | Selectable Workers AI insight model & deprecation warning, Markdown insights, excerpt quotes |
| [`v0.4.0`](https://github.com/ifooling/yaf/tree/v0.4.0) | AI usage ring, deploy preflight, agent install / upgrade guides |
| [`v0.3.0`](https://github.com/ifooling/yaf/tree/v0.3.0) | Lenses (todo / private) and private-memo masking |
| [`v0.2.0`](https://github.com/ifooling/yaf/tree/v0.2.0) | AI-native: hybrid search, related notes, insights, MCP, API tokens, CLI, WeChat capture |
| [`v0.1.0`](https://github.com/ifooling/yaf/tree/v0.1.0) | The original simple version: memos, Markdown, tags, keyword search, export, themes, heatmap. No AI, API or WeChat |

Per-version upgrade notes: [CHANGELOG.md](CHANGELOG.md).

## Community

yaf is shared and discussed on the [LINUX DO](https://linux.do) community.

## License

- The project is licensed under the [GNU AGPL-3.0](LICENSE). This applies to every version in this repository, including early commits that predate the LICENSE file.
  - You may use, modify, fork, and self-host it, including for commercial purposes.
  - If you distribute a modified version, or let others use a modified version over a network, you must publish its complete source under the same license and state what you changed.
  - This repository (<https://github.com/ifooling/yaf>) is a modified fork of [uxgnod/yaf](https://github.com/uxgnod/yaf), keeping the original copyright notice and publishing all changes in [CHANGELOG.md](CHANGELOG.md) under AGPL-3.0. Keep the copyright and source attribution when redistributing or hosting.
- The name and icons are not licensed with the code; see [TRADEMARKS.md](TRADEMARKS.md).
- The command-line tool in `packages/cli/` is licensed under [MIT](packages/cli/LICENSE).
- Third-party code and dependencies: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- Contributing: see [CONTRIBUTING.md](CONTRIBUTING.md).

Copyright © 2026 uxgnod · Modified by ifooling
