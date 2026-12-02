# Changelog

Each entry lists what an upgrade needs. Upgrade procedure: [docs/AGENT-UPGRADE.md](docs/AGENT-UPGRADE.md).

Legend: **Migrations** = D1 files applied by `npm run db:migrate:remote`. **Resources** = Cloudflare things to create before deploying. **Secrets** = `wrangler secret put`. **Action required** = anything else.

## Unreleased

Image attachments from the web app.

- **Web image uploads**: pick files from the editor toolbar, paste a screenshot, or drop files onto the editor. Each image is inserted at the cursor as Markdown `![图片](/api/attachments/<id>)`, so it lives inside the note body. The attachment id is generated in the browser, which is why the URL is final before upload: files travel with the note in a single `multipart/form-data` request (`POST /api/memos` / `PATCH /api/memos/:id`, each file's part filename carries its id), so a failed upload never leaves a dangling reference or an empty memo. Limits: 8 MB per image, 24 MB per submission, 9 images per memo; formats: JPEG / PNG / GIF / WebP / AVIF (SVG is rejected — it can carry scripts). Originals are stored in the existing `MEDIA` R2 bucket under `u/<userId>/<memoId>/<attachmentId>.<ext>`.
- **Display & removal**: inline images render in place (click for a lightbox, on public pages the URL is rewritten to `/api/public/attachments/:id` so anonymous visitors can load them), and they are filtered out of the attachment strip so nothing shows twice. Deleting the Markdown line and saving prunes the attachment row and its R2 object (`pruneInlineImages`); WeChat attachments, which were never referenced in the body, are never touched. Private memos keep inline image lines when masking, so their images stay visible.
- **Optional auto-descriptions**: Settings › 洞察与搜索 › 图片附件 toggles `user_settings.describe_uploads` (default **off**). When on, new uploads are described in the background with the vision model (~30–45 neurons each), the description is written to `attachments.description` and the memo is re-indexed so image content becomes searchable. Private memos are always skipped. WeChat images keep describing unconditionally.
- **Migrations**: `0011_web_uploads.sql` (adds `user_settings.describe_uploads INTEGER NOT NULL DEFAULT 0`).
- **Resources / Secrets**: none — reuses the existing `MEDIA` R2 binding (web uploads require R2; without it the API returns `没有绑定 R2 存储，无法上传图片`).
- **Action required**: `npm run db:migrate:remote` for existing deployments (or let the worker auto-migrate on the first request / cron tick).

## v1.0.0 (2026-12-02)

First major release with a redesigned visual system, CodeMirror 6 editor, rich Markdown rendering, public notes & share links, manual privacy mode, and automatic runtime D1 migrations.

- **UI redesign, palettes & reading experience**:
  - Redesigned visual system and unified custom icon set; unified headings to sans-serif while reserving serif typography for excerpt quotes.
  - Added 3 color palettes (`sage` 松烟素笺 / `indigo` 青岚靛墨 / `clay` 陶釉暖茶) alongside light / dark / system themes, and a sidebar "漫游" shortcut to `/explore`.
  - Auto-collapse long memos (over ~15 lines) with expand/collapse toggle; styled task checkboxes and completed items; zebra-striped Markdown tables; custom confirmation dialogs; OS-aware shortcut hints (`⌘` on macOS, `Ctrl` on Windows/Linux).
- **CodeMirror 6 editor & rich Markdown**:
  - Upgraded the editor to CodeMirror 6: Markdown syntax highlighting, `#tag` and `:emoji:` shortcode autocompletion, list continuation, and `⌘/Ctrl+B` / `⌘/Ctrl+I` / `⌘/Ctrl+K` / `⌘/Ctrl+Enter` / `Esc` shortcuts.
  - Direct interactive task checkboxes: click task list checkboxes directly on private memo cards to toggle completion and auto-save back to Markdown.
  - Standard GitHub `:emoji:` shortcodes (`gemoji`), lazy-loaded theme-aware `mermaid` diagrams, Obsidian-style `> [!note]` callouts (including Chinese aliases), syntax-highlighted fenced code blocks (`highlight.js`) with one-click copy, and two-tier blockquotes (lightweight quotes vs. excerpt quotes with `— source`).
- **Public notes & share links**:
  - Public notes: mark a memo as public and it appears on `/explore` and its own `/m/:id` page, viewable without logging in.
  - Share links: create multiple links (`/s/:token`) per memo with an optional 6–64 character password, 1/7/30-day expiry, view count, password reset, and instant revoke. Password unlocks last 12 hours per browser; 8 failed attempts lock that link + IP for 15 minutes.
  - Default visibility for new notes (Settings › 分享与公开): pick 仅自己 or 公开 for notes created from the web app and the CLI; MCP, WeChat and insight saves always stay 仅自己.
  - Settings › 分享与公开: public page switch, title, description, public memo list, and share-link management.
- **Manual privacy marking (AI judge & todo lens removed)**:
  - Removed Workers AI (`clef-flash`) automatic classification and the todo lens to eliminate unwanted AI token usage and misclassifications.
  - Kept the private lens with manual privacy toggling and deterministic local line masking (preserves plain headings and tag-only lines for search while masking sensitive values with `••••`). Private memos are excluded from semantic vectors, API tokens and exports; marking a memo private immediately unpublishes it, revokes all share links and clears existing unlocks.
- **Runtime automatic migrations & build fixes**:
  - Worker automatically applies pending `migrations/*.sql` on first request or cron using Wrangler's `d1_migrations` table (idempotent with `npm run db:migrate:remote`), splitting SQL into single statements and executing each file in one `batch()` transaction (fixing `D1Database.exec()` multi-line SQL errors).
  - Split browser (`tsconfig.json`) and Workers (`tsconfig.worker.json`) TypeScript configurations.
- **Migrations** (applied automatically on deploy, or manually via `npm run db:migrate:remote`):
  - `0008_public_shares.sql` (adds `memos.visibility`; adds `memo_shares`, `share_unlocks`, `share_attempts`, `site_settings`)
  - `0009_default_visibility.sql` (adds `user_settings.default_visibility`, default `private`)
  - `0010_drop_judge.sql` (**Breaking schema change**: drops `memo_labels` table and `memos.judged_rev` column, rebuilds `idx_memos_public`)
- **Resources / Secrets**: none.
- **Action required**: because `0010_drop_judge.sql` drops `memo_labels` and `memos.judged_rev`, rolling back to `v0.4.x` after upgrading requires restoring D1 via Time Travel. Back up or note a D1 Time Travel bookmark before upgrading if you need rollback capability.

## v0.4.1

> **Recommended upgrade before 2026-11-20**: Cloudflare is retiring `@cf/qwen/qwen3-30b-a3b-fp8` (the previous default Workers AI insight model) on **November 20, 2026**, after which requests to it fail with `HTTP 410 Gone` (`5028`).

- Selectable Workers AI insight model (Settings › Insights & Search › Insight model): pick from active Free Plan models (`@cf/qwen/qwen3.8-27b`, `@cf/google/gemma-4-26b-a4b-it`, `@cf/zai-org/glm-4.7-flash`, `@cf/moonshotai/kimi-k2.5`, etc.) or Paid Plan models (`@cf/deepseek-ai/deepseek-v4.1-flash-1017`, `@cf/zai-org/glm-5.3`), and toggle thinking mode (`enable_thinking`) when supported. New installs default to `@cf/qwen/qwen3.8-27b` (thinking off); existing installs with active insight plans keep their current setting and show a deprecation warning until switched.
- Insights now write Markdown (quotes, lists, inline code), recall up to 20 related history memos per note, and receive computed tag counts and open tasks as data facts.
- Quotes (`>`) render as excerpts: a tinted block with a hanging quote mark and serif text; a last line starting with `— ` or `——` becomes the source line at the bottom right. `#tags` in a memo body are only linked when they are real tags of that memo.
- Migrations: none
- Resources: none
- Secrets: none
- **Action required** (existing Insights users): after deploying `v0.4.1`, open **Settings › 洞察与搜索 › 洞察模型**, click **更换模型**, and switch from `@cf/qwen/qwen3-30b-a3b-fp8` to `@cf/qwen/qwen3.8-27b` or `@cf/google/gemma-4-26b-a4b-it`.

## v0.4.0

- Sidebar AI usage ring: today's Workers AI neurons for the account, admin only. Hidden until configured.
- WeChat image descriptions use `@cf/qwen/qwen3.8-27b` (thinking off). Descriptions already stored are not recomputed.
- `npm run deploy` now runs a preflight check (needs `database_id`, no pending migrations). `main` no longer contains a `database_id`; keep it on your own `deploy` branch.
- Migrations: none
- Resources: none
- Secrets (all optional, only for the usage ring): `CF_ACCOUNT_ID`, `CF_ANALYTICS_TOKEN`, `AI_PLAN` (`paid` if on a paid plan)
- Action required: if you previously deployed from a checkout that had `database_id` committed on `main`, move it to a `deploy` branch (see upgrade doc step 0). `AI_PLAN` is no longer in `wrangler.jsonc` `vars`; set it as a secret if you are on a paid plan.

## v0.3.0

- Lenses (todo / private) judged by Workers AI Clef; private memos are masked for search, tokens and export.
- Migrations: `0007_lenses.sql` (adds `memo_labels`; adds columns to `memos`, all with defaults)
- Resources / Secrets: none
- Existing memos are judged in the background after deploy (the 15-minute cron). Until judged they are not visible to API tokens (CLI / API / MCP).

## v0.2.1

- Card editor closes on outside click; clearer device code on the CLI approval page.
- Migrations / Resources / Secrets: none

## v0.2.0

AI-native release: hybrid search, related notes, insights, MCP, API tokens, CLI, WeChat capture. Licensed AGPL-3.0.

- Migrations: `0002`–`0006` (new tables, FTS5 index, new columns with defaults)
- Resources (all new since v0.1.0):
  - Vectorize index `yaf-memos` (1024 dims, cosine) + metadata index on `userId`
  - Workers AI binding, two Workflows, one Durable Object class, a cron trigger (all declared in `wrangler.jsonc`; created on deploy)
  - R2 bucket `yaf-media` — optional; remove `r2_buckets` from `wrangler.jsonc` if you do not enable R2
- Secrets: `ENCRYPTION_KEY` (required: 32 random bytes, base64)
- Action required: after the first deploy, open Settings › search index and run the backfill, or wait for the cron to embed existing memos.

## v0.1.0

The original simple version: memos, Markdown, tags, keyword search, export, themes, heatmap. D1 only.

- Migrations: `0001_init.sql`
