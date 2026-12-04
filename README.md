# mote

English · [中文](README.zh-CN.md)

**This repository is a fork of [uxgnod/yaf](https://github.com/uxgnod/yaf).** It is not the upstream project and is not affiliated with or endorsed by its author. Upstream copyright and its [AGPL-3.0](LICENSE) license are kept, and every change made in this fork is public in the commit history.

mote is a self-hosted, [flomo](https://flomoapp.com)-style quick-capture memo app — a mote of thought, kept. A single Cloudflare Worker serves the React web app and the API; D1 holds the data, Vectorize and Workers AI power search and insights. It runs within Cloudflare's free tier.

<p align="center">
  <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/ifooling/mote"><img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare"></a>
</p>

<p align="center"><img src="docs/screenshots/hero.png" alt="mote: nested tags, heatmap, Markdown editor, and notes in Chinese and English" width="860"></p>

## What this fork changes

- **Renamed to mote**: the app name, UI copy, favicon and brand mark, CLI (`mote-cli`, command `mote`), and every Cloudflare identifier (`mote-db`, `mote-memos`, `mote-media`, `mote-index` / `mote-insight`, plus the `mote_sid` / `mote_pat_` / `mote_share_` cookie and token prefixes) were renamed. No upstream identifier is kept, so this is a clean deployment, not an in-place upgrade — see [Renamed to mote](#renamed-to-mote).
- **Visual redesign**: a unified icon set, 3 color palettes (`sage` / `indigo` / `clay`), light / dark / follow-system modes, and a sidebar shortcut to the public `/explore` page.
- **Statistics page and attachment library**: new `/stats` (totals, source distribution, top tags, writing streaks, a year heatmap and a monthly trend) and `/attachments` (an image / voice / file grid that jumps back to the original memo).
- **CodeMirror 6 editor** with inline image attachments, replacing the upstream textarea.
- **Richer Markdown**: clickable task checkboxes, Mermaid, Obsidian-style callouts, highlighted code with copy buttons, two-tier quotes, zebra tables, and long-memo folding.
- **Public notes & share links** with passwords, expiry, view counts, and instant revoke.
- **AI auto-classification and the todo lens removed**; privacy is marked by hand only, and private memos are excluded from vectors, exports, and sharing.
- **Saved views and search syntax**: save tags / search filters as sidebar views; the search box understands `tag:`, `has:`, `is:`, `source:`, `before:`, `after:` and `pinned:`; `⌘/Ctrl+K` opens a command palette for new memos, search, tags / views / themes. Memos carry computed properties in `memos.props`.
- **Runtime D1 migrations**: the Worker applies pending migrations itself, so upgrading is just deploy.

Everything else listed below — hybrid search, scheduled insights, MCP, API tokens, CLI, WeChat capture, export — comes from upstream and still works.

## Features

### Writing and editing

- **CodeMirror 6 editor**: WYSIWYG Markdown preview — the line you are editing keeps its source, while the rest fold their markers away; headings, lists, quotes, bold / italic / strikethrough, inline code, links, `#tags`, `:emoji:`, inline images and task checkboxes are rendered in place. It also provides `#tag` and `:emoji:` autocompletion, automatic list continuation, platform-aware shortcut hints, and `⌘/Ctrl+B` (bold), `⌘/Ctrl+I` (italic), `⌘/Ctrl+K` (command palette), `⌘/Ctrl+Shift+K` (inline code), `⌘/Ctrl+Enter` (save), `Esc` (cancel).
- **Inline image attachments**: pick files from the toolbar, paste a screenshot, or drop files onto the editor. Each image is inserted at the cursor as `![image](/api/attachments/…)`, previews from a local blob before upload, lives inside the note body, and uploads together with the memo on save. Limits: 8 MB per image, 24 MB per submission, 9 images per memo; JPEG / PNG / GIF / WebP / AVIF (SVG is rejected). Click an inline image for a lightbox; deleting its Markdown line removes the file. Requires the R2 binding.
- **Rich Markdown rendering**:
  - **Task lists**: click a checkbox directly on a memo card to toggle `[ ]` / `[x]` and save it back to Markdown.
  - **Emoji shortcodes**: standard GitHub shortcodes such as `:tent:` or `:+1:`, rendered through `gemoji`.
  - **Mermaid**: `` ```mermaid `` blocks render lazily and re-render when the theme changes.
  - **Callouts**: Obsidian-style `> [!note]`, `> [!tip]`, `> [!warning]`, `> [!caution]` and friends, with Chinese aliases such as `> [!注意]`.
  - **Code blocks**: `highlight.js` syntax highlighting, language badges, and a one-click copy button.
  - **Two-tier quotes**: plain quotes get an accent bar; quotes whose last line starts with `— ` or `——` become serif excerpt cards with the source at the bottom right.
  - **Tables and long memos**: zebra-striped tables; with long-note folding turned on in Settings, memos taller than about 15 lines fold into a preview with smooth expand / collapse controls. It is off by default — lists show full text until you ask for the compact view.
- **Manual privacy marking**: flag sensitive memos from the built-in Private view. Local deterministic rules mask values with `••••` while keeping headings and tag-only lines searchable, exclude the memo from semantic vectors, API tokens and exports, unpublish it, and revoke all of its share links.
- **Source badges and auto-tags**: every memo shows where it came from (web / WeChat / CLI / API / MCP), and Settings › API Token can add an automatic tag per source.

<p align="center"><img src="docs/screenshots/editor.png" alt="Editing a memo in CodeMirror: Mermaid, table and tags as Markdown source" width="680"></p>

<sub>Editing a memo in CodeMirror: write Markdown directly, with the toolbar and save shortcut at the bottom.</sub>

<p align="center"><img src="docs/screenshots/image-lightbox.png" alt="Lightbox preview of an inline image" width="860"></p>

<sub>Click an inline image to open the lightbox.</sub>

### Organizing and reading

- **Nested tags**: `#tags` and `#a/b/c` are extracted automatically, ignoring code blocks and `# headings`. Ancestor tags are materialized in `memo_tags` on write (`a/b/c` also stores `a` and `a/b`), so a parent filter is exact membership and naturally includes every child; the sidebar shows per-tag counts as a collapsible tree.
- **Pinning**: pin any memo from its `⋯` menu to float it above the timeline in the all-notes view. Also available over the API, CLI (`mote pin` / `mote unpin`) and MCP (`pin_memo`).
- **Saved views**: save tags / search / property conditions as sidebar views and switch with one click. `/views` is the management page: create, edit, delete, reorder, with an icon / emoji picker that supports search, pasted emoji and resetting to the default icon. The editor has a nested condition tree (AND / OR / NOT), an advanced JSON mode, server-side validation and preview. Built-in templates (pinned, recently edited, public, unpublished, unfinished tasks, link-or-code, images, attachments, WeChat, content keyword and more) fill the form in one click, either replacing or appending to existing conditions. Filters are stored server-side as a versioned AST with arbitrary AND / OR / NOT nesting, so a view can stack with search and tag filters and survives reloads and other devices.
- **Search syntax**: the search box understands `tag:reading`, `has:image`, `has:task`, `has:code`, `is:public`, `source:wechat`, `after:2024-01-01`, `before:2024-02` and `pinned:`, mixed freely with free text; dates also accept `today`, `7d` and `2w`.
- **Computed properties**: on write, a shared parser derives `title`, `has_link`, `has_code`, `has_task_list`, `has_incomplete_tasks` and `has_inline_image` into `memos.props`. Property chips appear under each card, and both search syntax and saved views reuse the same results. Existing memos are backfilled in batches by a Workflow.
- **Command palette**: `⌘/Ctrl+K` opens a palette for creating a memo, searching, switching tags / views / themes and jumping to the calendar, stats, attachments, insights or settings.
- **Archive and trash**: archive a memo from its `⋯` menu to hide it from the timeline, search, public pages and insight material without deleting it. Deleting moves a memo to the Trash instead, keeping its content and attachments so it can be restored; the cron purges it permanently 30 days later. Share links are revoked immediately when a memo is trashed.
- **Sidebar and stats**: total memo count, per-tag counts, and a 16-week activity heatmap.
- **Statistics and attachment library**: `/stats` summarizes totals, source distribution, top tags, writing streaks, a year heatmap, and a 12-month trend; `/attachments` shows images / voice / files in a paginated grid, and each item jumps back to its memo.
- **Calendar**: a month view with the memo count for each day; pick a day to read its timeline, switch months, or jump back to today.
- **Themes and palettes**: light / dark / follow-system, each paired with three palettes — 松烟素笺 `sage`, 青岚靛墨 `indigo`, 陶釉暖茶 `clay`.
- **Responsive layout**: the timeline, calendar, editor, search, settings and insights all work on phone-sized screens.
- **Export**: download everything, a single tag, or a saved view, as Markdown or JSON.

<p align="center">
  <img src="docs/screenshots/themes/sage.png" alt="Sage palette, light mode" width="380">
  <img src="docs/screenshots/themes/indigo.png" alt="Indigo palette, light mode" width="380">
</p>
<p align="center">
  <img src="docs/screenshots/themes/clay.png" alt="Clay palette, light mode" width="380">
  <img src="docs/screenshots/themes/sage-dark.png" alt="Sage palette, dark mode" width="380">
</p>

<sub>Three palettes — 松烟素笺 sage, 青岚靛墨 indigo, 陶釉暖茶 clay — shown in light mode, plus sage in dark mode.</sub>

<p align="center"><img src="docs/screenshots/mobile.png" alt="Phone-sized layout" width="260"></p>

<sub>On narrow screens the sidebar collapses and the timeline switches to a single column.</sub>

### Public notes, sharing and privacy

- **Public notes**: mark a memo as public and it appears on the `/explore` timeline and its own `/m/:id` page, readable without an account. The public site title, description and list are configured in Settings › 分享与公开.
- **Share links**: create several links per memo at `/s/:token`, each with an optional 6–64 character password, 1 / 7 / 30-day or permanent expiry, a view counter, password reset, and instant revoke. Password unlocks last 12 hours per browser; 8 failed attempts lock that link and IP for 15 minutes.
- **Default visibility**: choose whether new notes from the web app and the CLI start private or public. MCP, WeChat and insight-saved memos always stay private.
- **No silent exposure**: switching a memo to private immediately unpublishes it and revokes every share link.

<p align="center"><img src="docs/screenshots/share-dialog.png" alt="Share dialog with password and expiry controls" width="581"></p>

<sub>Creating a share link: optional password, expiry, view count, password reset and instant revoke.</sub>

<p align="center"><img src="docs/screenshots/explore.png" alt="The public /explore timeline" width="860"></p>

<sub>The public timeline at <code>/explore</code> — no account needed.</sub>

<p align="center"><img src="docs/screenshots/share-unlock.png" alt="A memo opened through a share link" width="860"></p>

<sub>A memo opened through <code>/s/:token</code>.</sub>

<p align="center"><img src="docs/screenshots/settings-sharing.png" alt="Settings: default visibility, public page and share links" width="600"></p>

<sub>Settings › 分享与公开: default visibility, the public page, and every active or revoked link.</sub>

<p align="center"><img src="docs/screenshots/privacy-lens.png" alt="Private memo with local masking" width="664"></p>

<sub>Private memos are masked locally: sensitive values become `••••`, while the heading, labels and tags stay searchable.</sub>

### AI-native search and insights

- **Hybrid search**: D1 FTS5 with Chinese word segmentation plus multilingual `bge-m3` embeddings in Vectorize, merged with reciprocal rank fusion. Choose hybrid, keyword-only or semantic-only mode, and sort by relevance or time; results show match badges and highlight keywords.
- **Related notes**: every memo can list its nearest neighbours by embedding similarity.
- **Scheduled insights**: daily / weekly / monthly / custom-cron plans review your memos and write Markdown reports about recurring themes, new connections, unfinished items and questions worth asking. Each claim carries a dated citation that links back to the source memo; tag frequencies and open tasks are counted in code before prompting. Plans set the window, tag scope, perspective, extra prompt and model.
- **Model choice**: pick any active Workers AI model on the Free or Paid plan, toggle thinking mode where supported, bring your own Claude API key (stored encrypted with `ENCRYPTION_KEY`), or point at any OpenAI-compatible endpoint (base URL + model + API key, called directly without AI Gateway).
- **Feedback**: rate reports, and save a report back into the timeline as a memo.
- **AI usage ring (optional)**: admins can see today's (UTC) Workers AI neuron consumption, split into embeddings / image descriptions / insights / other.

### Capture from anywhere

- **WeChat (experimental, unofficial protocol)**: scan a QR code to link a WeChat ClawBot. Text, images and voice messages become memos, with an "已记录" confirmation reply; images become thumbnails, and voice messages keep their transcript and play in the browser. Capture rules and a verification-code step are configurable.
- **CLI**: the `mote` command logs in through a browser device code, then adds, searches, tags and exports from the terminal.
- **API tokens**: scoped, revocable tokens (`memos:read`, `memos:write`, `export`, `insights:read`) with optional expiry; plaintext is shown once.
- **MCP server**: a Streamable HTTP endpoint at `/mcp` exposes `search_memos` (with a `view` parameter), `list_memo_views`, `get_memo`, `add_memo`, `get_related`, `list_tags` and `list_insights` to Claude Code or any MCP client.

<p align="center"><img src="docs/screenshots/search-hybrid.png" alt="Hybrid search results with keyword and semantic badges" width="600"></p>

<sub>Hybrid search: keyword hits are highlighted, semantic hits carry a similarity badge.</sub>

<p align="center"><img src="docs/screenshots/related.png" alt="Related notes ranked by similarity under a memo" width="600"></p>

<sub>Related notes under a memo, ranked by embedding similarity.</sub>

<p align="center"><img src="docs/screenshots/insights-report.png" alt="A weekly insight report with citations" width="700"></p>

<sub>A weekly insight report; each claim links back to the memos behind it.</sub>

### Operations

- **Zero-ops migrations**: the Worker checks `d1_migrations` and applies pending `migrations/*.sql` files statement by statement in a single `batch()` transaction on first request or cron — idempotent with `npm run db:migrate:remote`.
- **Deploy preflight**: `npm run deploy` refuses to run when the D1 binding has no `database_name`, or when online migrations are pending.
- **Accounts and sessions**: first-run admin setup (optionally guarded by `SETUP_TOKEN`), password change that invalidates other sessions, session overview, and sign-out of other devices.

<p align="center"><img src="docs/screenshots/wechat.png" alt="WeChat connection page with a blurred QR code" width="600"></p>

<sub>Link a WeChat ClawBot by scanning a QR code (blurred here).</sub>

<p align="center"><img src="docs/screenshots/settings-api.png" alt="API tokens, MCP and CLI setup, automatic tags" width="600"></p>

<sub>Settings › API Token: tokens, MCP and CLI setup commands, and per-source automatic tags.</sub>

## Tech stack

- **Runtime**: Cloudflare Workers (Hono) + Static Assets (React SPA), one Worker for everything.
- **Storage**: D1 (SQLite + FTS5), Vectorize (1024-dim cosine), R2 for attachments (optional), Durable Objects for WeChat long polling.
- **AI**: Workers AI (`@cf/baai/bge-m3` embeddings, selectable insight models) or Claude, routed through AI Gateway; Workflows handle re-indexing and insight generation; a 15-minute cron starts due plans and backfills missing embeddings.
- **Frontend**: React 19 + Vite (`@cloudflare/vite-plugin`, running in `workerd` locally) + CodeMirror 6.
- **Markdown**: marked (GFM) + highlight.js + Mermaid + gemoji + DOMPurify.

## Requirements

- Node.js 20+ and npm
- A Cloudflare account (the free plan is enough)
- Optional: R2 for image attachments and WeChat media

## Local development

```bash
npm install
npm run db:migrate:local   # initialize local D1; the Worker also auto-migrates on first request
echo "ENCRYPTION_KEY=$(openssl rand -base64 32)" >> .dev.vars
# Workers AI and Vectorize have no local emulation, so local dev calls the real services (needs wrangler login)
npm run dev                # http://localhost:5173
```

The first visit opens the "create admin account" page.

## Deploy to Cloudflare

Full guide — resource list, what every variable does and which values it accepts, quotas and troubleshooting: [`docs/deploy-cloudflare.md`](docs/deploy-cloudflare.md) (Chinese).

### One-click deploy

The button above copies this repository into your GitHub account, provisions D1 (`mote-db`), Vectorize (`mote-memos`), R2 (`mote-media`), the WeChat Durable Object and Workers AI from `wrangler.jsonc`, then builds and deploys with Workers Builds. Secrets are read from [`.dev.vars.example`](.dev.vars.example): the setup page asks for `ENCRYPTION_KEY` (`openssl rand -base64 32`) and, optionally, `SETUP_TOKEN` plus the AI usage pair.

The config file only declares bindings — those must exist at deploy time and cannot be read from runtime variables. Everything else (`ENCRYPTION_KEY`, `SETUP_TOKEN`, `CF_ACCOUNT_ID`, `CF_ANALYTICS_TOKEN`, `AI_PLAN`, plus the optional `AI_GATEWAY_ID` / `IMAGE_DESCRIPTION_ENABLED`) lives in the Worker's **Settings → Variables and Secrets**. `keep_vars: true` makes `wrangler deploy` leave those alone. The full annotated template with every name and default is [`wrangler.jsonc.demo`](wrangler.jsonc.demo): `cp wrangler.jsonc.demo wrangler.jsonc` to start from it.

Once it finishes, open the Worker URL and create the admin account. D1 migrations apply by themselves on that first request, so the fresh database needs no extra step.

On the setup page the Vectorize binding asks for an index name, dimensions and a metric: keep **1024** dimensions and pick **cosine**. `bge-m3` embeddings are 1024-dimensional, and the app reads the returned score as a 0–1 similarity (search and related-note thresholds, plus the similarity bars), which only holds for cosine. A wrong metric cannot be changed later — the index has to be deleted and every vector recomputed.

### Manual deploy

The D1 binding carries only the database name (`mote-db`) — no `database_id`. On deploy Wrangler reuses the database with that name and creates one only when nothing matches, so no id ever lands in the repository and a fresh clone deploys as-is. `npm run provision` fills in what automatic provisioning cannot: the Vectorize index plus its `userId` metadata index, and it double-checks D1 / R2 along the way. It is idempotent, and `npm run provision -- --dry-run` only prints the plan.

All Cloudflare resources are named after the app — `mote-db`, `mote-memos`, `mote-media`, and the `mote-index` / `mote-insight` workflows declared in `wrangler.jsonc`. Create them fresh as shown below; a deployment carried over from the upstream `yaf` names is not supported.

Runtime variables and secrets are not in the config file at all: set them once in the dashboard (or with `npx wrangler secret put` / `npx wrangler vars`), and keep `keep_vars: true` so deploys do not clear them. See the inventory at the bottom of [`wrangler.jsonc.demo`](wrangler.jsonc.demo).

```bash
npx wrangler login
npm run provision                      # creates/checks D1, R2 and the Vectorize index (no ids involved)
npx wrangler secret put SETUP_TOKEN    # recommended: prevents anyone else from claiming the admin account
openssl rand -base64 32 | npx wrangler secret put ENCRYPTION_KEY
npm run deploy                         # preflight checks the binding name and pending migrations
```

With `SETUP_TOKEN` set, the setup page asks for it. Once the admin account exists, `/api/auth/setup` is permanently disabled.

### Automatic deploy (Git integration)

Deploying `main` with Workers Builds needs no build variables: bindings carry names only, the D1 binding already on the deployed Worker is inherited as-is, and resource ids stay on Cloudflare's side, so the repository never contains one.

`npm run deploy` runs preflight, `vite build`, then `wrangler deploy`. Inside Workers Builds, preflight only validates the config — migrations are still applied by the Worker on the first request; locally it also checks the remote database for pending migrations.

### Optional: AI usage ring

The sidebar's bottom-right corner shows today's (UTC) account-wide Workers AI neuron usage. It is admin-only and hidden until configured.

1. Find your account ID with `npx wrangler whoami`, or from the Cloudflare dashboard.
2. Create an API token with **Account Analytics: Read**, then store it:
   ```bash
   npx wrangler secret put CF_ACCOUNT_ID
   npx wrangler secret put CF_ANALYTICS_TOKEN
   npx wrangler secret put AI_PLAN     # optional: enter "paid" on a paid plan
   npm run deploy
   ```
3. Usage is cached for 5 minutes and grouped by model into embeddings / image descriptions / insights / other.

## Upgrading

Pending D1 migrations run automatically at runtime, so upgrading is: pull the new code, run `npm run deploy`.

Before a deploy that touches the schema, record a restore point:

```bash
npx wrangler d1 time-travel info mote-db
```

### Renamed to mote

Every identifier moved from `yaf` to `mote`: the Worker service, the D1 database, the Vectorize index, the R2 bucket, both workflows, and the `mote_sid` / `mote_pat_` / `mote_share_` cookie and token prefixes. Nothing is read from the old names, so treat an existing deployment as disposable:

1. Create `mote-db`, `mote-memos` and `mote-media` as described in [Deploy to Cloudflare](#deploy-to-cloudflare), then deploy — the new Worker service applies its own migrations on first request.
2. Re-create the admin account on first visit (optionally guarded by `SETUP_TOKEN`), and re-issue API tokens, CLI logins and MCP configs — old `yaf_pat_…` tokens are rejected and old `yaf_sid` sessions no longer work.
3. Re-link WeChat: bindings live in the Durable Object of a service, so nothing follows the rename.
4. Point the custom domain / route at the new service, then delete the old `yaf` service, D1 database, Vectorize index, R2 bucket and the `yaf-index` / `yaf-insight` workflows.

### v1.1.0

- New: inline image attachments. They reuse the existing `MEDIA` R2 bucket; without R2 the upload API returns an explicit error and everything else keeps working.
- Migration `0011_web_uploads.sql` is applied automatically at runtime, or manually with `npm run db:migrate:remote`.
- No new secrets or Cloudflare resources.
- Documentation now lives in this README; the previous `docs/AGENT-*.md`, `CONTRIBUTING.md`, `TRADEMARKS.md` and `CHANGELOG.md` were removed.

## CLI

```bash
npm install -g mote-cli
mote login --host https://<your-domain>   # confirm in the browser; the token is saved under ~/.config/mote/
echo "idea #inbox" | mote add
mote search keyword --tag inbox
mote tags
mote export --tag inbox --format md -o inbox.md
```

From the repository: `npm run cli:build && node packages/cli/dist/index.js`. See [packages/cli/README.md](packages/cli/README.md).

## MCP

Create a token in Settings › API Token, then:

```bash
claude mcp add --transport http mote https://<your-domain>/mcp --header "Authorization: Bearer <token>"
```

## HTTP API

| Area | Endpoints |
| --- | --- |
| Auth | `/api/auth/status`, `setup`, `login`, `logout`, `me`, `password`, `sessions` |
| Memos | `/api/memos` (list / search / create; `?view=` applies a saved view, `&order_by=newest / oldest / updated`, `?day=&tz=` for a single day), `/api/memos/:id` (read / update / soft delete; `?permanent=1` purges), `/raw`, `/related`, `/visibility`, `/archive`, `/restore`, `/shares`, `/labels/:label`, `/api/memos/counts` |
| Saved views | `/api/views` (list / create), `/api/views/:id` (get / rename / update filter / delete), `/api/views/order` (reorder), `/api/views/validate`, `/api/views/preview` (validate / preview) |
| Tags & stats | `/api/tags`, `/api/stats?tz=` (add `&month=YYYY-MM` for that month's per-day counts), `/api/stats/detail?tz=` (statistics page) |
| Search index | `/api/search/status`, `/api/search/reindex` |
| Sharing (public) | `/api/public/site`, `/api/public/explore`, `/api/public/memos/:id`, `/api/public/shares/:token[/unlock|/lock]` |
| Settings | `/api/settings/public`, `/default-visibility`, `/ai`, `/auto-tags`, `/uploads` |
| Tokens & device login | `/api/tokens`, `/api/device/code`, `/api/device/:userCode` |
| Insights | `/api/insights`, `/api/insights/plans`, `/api/insights/:id/feedback`, `/save` |
| Export | `/api/export?tag=&view=&format=md\|json` |
| Attachments | `/api/attachments` (library list, `?kind=&cursor=`), `/api/attachments/:id`, `/api/public/attachments/:id` |
| WeChat | `/api/wechat`, `/api/wechat/qrcode`, `/api/wechat/rules` |
| MCP | `POST /mcp` (Bearer token) |

## License and credits

- This fork and upstream are licensed under [GNU AGPL-3.0](LICENSE).
- `packages/cli/` is licensed under [MIT](packages/cli/LICENSE).
- Third-party code and dependencies: see [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md).
- Original project and copyright: [uxgnod/yaf](https://github.com/uxgnod/yaf).
