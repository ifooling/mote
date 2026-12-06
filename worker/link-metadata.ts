// 链接预览元数据服务（仿 memos 的 GetLinkMetadata / BatchGetLinkMetadata）：
// - 复用 worker/lib/outbound-url.ts 做 SSRF 防护、手动重定向逐跳校验、超时与流式字节上限控制；
// - 解析网页 OG（og:title / og:description / og:image / og:site_name）、Twitter Card 与标准 HTML meta/title/favicon；
// - 结果缓存至 D1 `link_metadata` 表（成功 7 天、失败 6 小时），失败静默返回 null 供前端降级为普通链接。
import { Hono } from "hono";
import type { AppEnv, Env } from "./env";
import { requireScope } from "./auth";
import { fetchSafeOutbound, normalizeOutboundUrl } from "./lib/outbound-url";
import { extractPreviewUrls, type LinkMetadata } from "../shared/link-preview";

const OK_TTL_MS = 7 * 24 * 3600_000;
const FAILED_TTL_MS = 6 * 3600_000;
const FETCH_TIMEOUT_MS = 5_000;
const MAX_HTML_BYTES = 256 * 1024;
const MAX_REDIRECTS = 4;
const MAX_BATCH_URLS = 20;
/** 单次批量请求最多发起的上游抓取数（6 × 最多 5 跳 = 30，留足余量低于 Workers 免费版 50 子请求上限） */
const MAX_LIVE_FETCH_PER_BATCH = 6;
const FETCH_CONCURRENCY = 4;
const HTML_CONTENT_TYPES = ["text/html", "application/xhtml+xml"] as const;

interface LinkMetadataRow {
  url: string;
  status: string;
  title: string | null;
  description: string | null;
  image: string | null;
  site_name: string | null;
  favicon: string | null;
  fetched_at: number;
  expires_at: number;
}

interface CacheWriteEntry {
  url: string;
  status: "ok" | "failed";
  title: string | null;
  description: string | null;
  image: string | null;
  siteName: string | null;
  favicon: string | null;
  fetchedAt: number;
  expiresAt: number;
}

const NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: " ",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  copy: "©",
  reg: "®",
  trade: "™",
  middot: "·",
  bull: "•",
  laquo: "«",
  raquo: "»",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  times: "×",
  divide: "÷",
  plusmn: "±",
  deg: "°",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
};

function decodeHtmlEntities(input: string): string {
  return input.replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z]+);/g, (raw, entity: string) => {
    if (entity.startsWith("#x") || entity.startsWith("#X")) {
      const code = Number.parseInt(entity.slice(2), 16);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return raw;
    }
    if (entity.startsWith("#")) {
      const code = Number.parseInt(entity.slice(1), 10);
      if (Number.isFinite(code) && code > 0 && code <= 0x10ffff && (code < 0xd800 || code > 0xdfff)) {
        return String.fromCodePoint(code);
      }
      return raw;
    }
    return NAMED_ENTITIES[entity.toLowerCase()] ?? raw;
  });
}

function cleanText(raw: string | undefined, maxLen: number): string {
  if (!raw) return "";
  return decodeHtmlEntities(raw).replace(/\s+/g, " ").trim().slice(0, maxLen);
}

function detectCharset(contentType: string, bytes: Uint8Array): string {
  const headerMatch = contentType.match(/charset\s*=\s*["']?([a-zA-Z0-9._-]+)/i);
  if (headerMatch?.[1]) return headerMatch[1].trim();

  // 从前 4 KB 嗅探 <meta charset="..."> 或 http-equiv="content-type"（兼容属性任意顺序）
  const prefix = new TextDecoder("latin1").decode(bytes.subarray(0, Math.min(bytes.byteLength, 4096)));
  for (const m of prefix.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = parseAttributes(m[0]);
    if (attrs.charset?.trim()) return attrs.charset.trim();
    if (attrs["http-equiv"]?.toLowerCase() === "content-type" && attrs.content) {
      const cs = attrs.content.match(/charset\s*=\s*["']?([a-zA-Z0-9._-]+)/i);
      if (cs?.[1]) return cs[1].trim();
    }
  }
  return "utf-8";
}

function decodeHtmlBytes(bytes: Uint8Array, contentType: string): string {
  const charset = detectCharset(contentType, bytes);
  try {
    return new TextDecoder(charset, { fatal: false }).decode(bytes);
  } catch {
    return new TextDecoder("utf-8", { fatal: false }).decode(bytes);
  }
}

function parseAttributes(tag: string): Record<string, string> {
  const attrs: Record<string, string> = {};
  const attrRe = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+))/g;
  for (const m of tag.matchAll(attrRe)) {
    const key = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? "";
    attrs[key] = val;
  }
  return attrs;
}

function resolveSafeAssetUrl(raw: string | undefined, baseUrl: string, excludeOrigin?: string): string {
  if (!raw) return "";
  const cleaned = decodeHtmlEntities(raw).trim();
  if (!cleaned) return "";
  try {
    const resolved = new URL(cleaned, baseUrl).toString();
    return normalizeOutboundUrl(resolved, { allowHttp: true, excludeOrigin }) ?? "";
  } catch {
    return "";
  }
}

/**
 * 从 HTML（优先截取 </head> 之前）解析 OG / Twitter Card / 标准 meta / title / favicon。
 * 若 title、description、image 全部为空则返回 null，避免前端渲染空卡片。
 */
function parseHtmlMetadata(
  html: string,
  finalUrl: string,
  excludeOrigin?: string,
): Omit<LinkMetadata, "url"> | null {
  const headEnd = html.search(/<\/head>/i);
  const scope = (headEnd >= 0 ? html.slice(0, headEnd) : html)
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, " ")
    .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, " ");

  const metaByKey = new Map<string, string>();
  for (const m of scope.matchAll(/<meta\b[^>]*>/gi)) {
    const attrs = parseAttributes(m[0]);
    const key = (attrs.property || attrs.name || "").trim().toLowerCase();
    const content = attrs.content?.trim();
    if (!key || !content) continue;
    // 保留页面首次出现的声明（部分站点在后面放次要图）
    if (!metaByKey.has(key)) metaByKey.set(key, content);
  }

  let faviconRaw = "";
  let appleIconRaw = "";
  for (const m of scope.matchAll(/<link\b[^>]*>/gi)) {
    const attrs = parseAttributes(m[0]);
    const relTokens = (attrs.rel || "").toLowerCase().split(/\s+/).filter(Boolean);
    const href = attrs.href?.trim();
    if (!href || !relTokens.length) continue;
    if (relTokens.includes("icon") && !faviconRaw) {
      faviconRaw = href;
    } else if (relTokens.includes("apple-touch-icon") && !appleIconRaw) {
      appleIconRaw = href;
    }
  }

  const titleTag = scope.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)?.[1];

  const title = cleanText(
    metaByKey.get("og:title") ?? metaByKey.get("twitter:title") ?? titleTag,
    300,
  );
  const description = cleanText(
    metaByKey.get("og:description") ?? metaByKey.get("twitter:description") ?? metaByKey.get("description"),
    500,
  );
  const image = resolveSafeAssetUrl(
    metaByKey.get("og:image:secure_url") ??
      metaByKey.get("og:image") ??
      metaByKey.get("twitter:image") ??
      metaByKey.get("twitter:image:src"),
    finalUrl,
    excludeOrigin,
  );
  const siteName = cleanText(metaByKey.get("og:site_name") ?? metaByKey.get("application-name"), 100);
  const favicon = resolveSafeAssetUrl(faviconRaw || appleIconRaw, finalUrl, excludeOrigin);

  if (!title && !description && !image) return null;

  return {
    title,
    description,
    image,
    ...(siteName ? { siteName } : {}),
    ...(favicon ? { favicon } : {}),
  };
}

function rowToMetadata(row: LinkMetadataRow): LinkMetadata | null {
  if (row.status !== "ok") return null;
  const title = row.title ?? "";
  const description = row.description ?? "";
  const image = row.image ?? "";
  if (!title && !description && !image) return null;
  return {
    url: row.url,
    title,
    description,
    image,
    ...(row.site_name ? { siteName: row.site_name } : {}),
    ...(row.favicon ? { favicon: row.favicon } : {}),
  };
}

async function readCachedRows(
  db: D1Database,
  urls: string[],
  now: number,
): Promise<Map<string, LinkMetadataRow>> {
  const map = new Map<string, LinkMetadataRow>();
  if (!urls.length) return map;
  const placeholders = urls.map(() => "?").join(", ");
  const { results } = await db
    .prepare(
      `SELECT url, status, title, description, image, site_name, favicon, fetched_at, expires_at
         FROM link_metadata
        WHERE url IN (${placeholders}) AND expires_at > ?`,
    )
    .bind(...urls, now)
    .all<LinkMetadataRow>();
  for (const row of results) map.set(row.url, row);
  return map;
}

async function writeCacheEntries(db: D1Database, entries: CacheWriteEntry[]) {
  if (!entries.length) return;
  const stmtSql = `INSERT INTO link_metadata (url, status, title, description, image, site_name, favicon, fetched_at, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(url) DO UPDATE SET
       status = excluded.status,
       title = excluded.title,
       description = excluded.description,
       image = excluded.image,
       site_name = excluded.site_name,
       favicon = excluded.favicon,
       fetched_at = excluded.fetched_at,
       expires_at = excluded.expires_at`;
  await db.batch(
    entries.map((e) =>
      db
        .prepare(stmtSql)
        .bind(
          e.url,
          e.status,
          e.title,
          e.description,
          e.image,
          e.siteName,
          e.favicon,
          e.fetchedAt,
          e.expiresAt,
        ),
    ),
  );
}

async function fetchOneMetadata(
  normalizedUrl: string,
  excludeOrigin?: string,
): Promise<{ entry: CacheWriteEntry; metadata: LinkMetadata | null }> {
  const now = Date.now();
  const res = await fetchSafeOutbound(normalizedUrl, {
    timeoutMs: FETCH_TIMEOUT_MS,
    maxBytes: MAX_HTML_BYTES,
    maxRedirects: MAX_REDIRECTS,
    excludeOrigin,
    allowedContentTypes: HTML_CONTENT_TYPES,
    stopMarker: "</head>",
  });

  if (!res || res.bytes.byteLength === 0) {
    return {
      entry: {
        url: normalizedUrl,
        status: "failed",
        title: null,
        description: null,
        image: null,
        siteName: null,
        favicon: null,
        fetchedAt: now,
        expiresAt: now + FAILED_TTL_MS,
      },
      metadata: null,
    };
  }

  const html = decodeHtmlBytes(res.bytes, res.contentType);
  const parsed = parseHtmlMetadata(html, res.url, excludeOrigin);
  if (!parsed) {
    return {
      entry: {
        url: normalizedUrl,
        status: "failed",
        title: null,
        description: null,
        image: null,
        siteName: null,
        favicon: null,
        fetchedAt: now,
        expiresAt: now + FAILED_TTL_MS,
      },
      metadata: null,
    };
  }

  const metadata: LinkMetadata = {
    url: normalizedUrl,
    ...parsed,
  };
  return {
    entry: {
      url: normalizedUrl,
      status: "ok",
      title: parsed.title || null,
      description: parsed.description || null,
      image: parsed.image || null,
      siteName: parsed.siteName || null,
      favicon: parsed.favicon || null,
      fetchedAt: now,
      expiresAt: now + OK_TTL_MS,
    },
    metadata,
  };
}

async function mapWithConcurrency<T, R>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor;
      cursor += 1;
      results[idx] = await worker(items[idx]);
    }
  });
  await Promise.all(runners);
  return results;
}

export interface BatchMetadataOptions {
  /** 禁止请求当前服务同源地址，防自请求循环 */
  excludeOrigin?: string;
  /** 仅读缓存，不发起任何出站请求（用于匿名公开页，彻底杜绝未登录 SSRF 滥用） */
  cacheOnly?: boolean;
  /** 忽略现有缓存（如手动刷新 6 小时失败缓存） */
  forceRefresh?: boolean;
}

/**
 * 批量获取链接元数据（仿 memos 的 BatchGetLinkMetadata）：
 * - 返回以调用方原始 URL 为 key 的映射表；
 * - 校验不通过、抓取失败或无有效 OG 时对应值为 null，前端静默降级为普通链接。
 */
export async function batchGetLinkMetadata(
  db: D1Database,
  rawUrls: readonly string[],
  opts: BatchMetadataOptions = {},
): Promise<Record<string, LinkMetadata | null>> {
  const out: Record<string, LinkMetadata | null> = {};
  const uniqueRaw = [...new Set(rawUrls.filter((u): u is string => typeof u === "string" && u.trim() !== ""))].slice(
    0,
    MAX_BATCH_URLS,
  );
  if (!uniqueRaw.length) return out;

  // 原始 URL -> 规范化公网 URL；不合规的直接标为 null（不查库、不发请求）
  const rawToNorm = new Map<string, string>();
  const normSet = new Set<string>();
  for (const raw of uniqueRaw) {
    const norm = normalizeOutboundUrl(raw, { allowHttp: true, excludeOrigin: opts.excludeOrigin });
    if (!norm) {
      out[raw] = null;
      continue;
    }
    rawToNorm.set(raw, norm);
    normSet.add(norm);
  }

  const normUrls = [...normSet];
  if (!normUrls.length) return out;

  const now = Date.now();
  const cached = opts.forceRefresh ? new Map<string, LinkMetadataRow>() : await readCachedRows(db, normUrls, now);
  const resolved = new Map<string, LinkMetadata | null>();
  const misses: string[] = [];

  for (const norm of normUrls) {
    const row = cached.get(norm);
    if (row) {
      resolved.set(norm, rowToMetadata(row));
    } else {
      misses.push(norm);
    }
  }

  if (!opts.cacheOnly && misses.length > 0) {
    const toFetch = misses.slice(0, MAX_LIVE_FETCH_PER_BATCH);
    const fetched = await mapWithConcurrency(toFetch, FETCH_CONCURRENCY, (url) =>
      fetchOneMetadata(url, opts.excludeOrigin),
    );
    const writes: CacheWriteEntry[] = [];
    for (let i = 0; i < toFetch.length; i += 1) {
      resolved.set(toFetch[i], fetched[i].metadata);
      writes.push(fetched[i].entry);
    }
    if (writes.length > 0) {
      await writeCacheEntries(db, writes).catch((e) => console.error("link_metadata cache write failed", e));
    }
  }

  for (const [raw, norm] of rawToNorm.entries()) {
    if (resolved.has(norm)) {
      out[raw] = resolved.get(norm) ?? null;
    } else if (opts.cacheOnly) {
      out[raw] = null;
    }
  }
  return out;
}

/** 单个链接元数据获取（仿 memos 的 GetLinkMetadata） */
export async function getLinkMetadata(
  db: D1Database,
  rawUrl: string,
  opts: BatchMetadataOptions = {},
): Promise<LinkMetadata | null> {
  const res = await batchGetLinkMetadata(db, [rawUrl], opts);
  return res[rawUrl] ?? null;
}

/** 新建 / 编辑非隐私 memo 后后台预热链接元数据缓存（不阻塞写入响应） */
export function scheduleWarmLinkMetadata(
  env: Env,
  ctx: ExecutionContext,
  memo: { content: string; private?: boolean },
  excludeOrigin?: string,
) {
  if (memo.private) return;
  const urls = extractPreviewUrls(memo.content);
  if (!urls.length) return;
  ctx.waitUntil(
    batchGetLinkMetadata(env.DB, urls, { excludeOrigin }).catch((e) =>
      console.error("warm link metadata failed", e),
    ),
  );
}

/** 定时任务：分批清理已过期的链接元数据缓存行（单次上限 500 行防 D1 超时） */
export async function cleanupLinkMetadata(env: { DB: D1Database }) {
  await env.DB.prepare(
    "DELETE FROM link_metadata WHERE url IN (SELECT url FROM link_metadata WHERE expires_at <= ? LIMIT 500)",
  )
    .bind(Date.now())
    .run();
}

// ---------- 认证路由：GetLinkMetadata / BatchGetLinkMetadata ----------

export const linkMetadata = new Hono<AppEnv>();

/** 单个链接抓取 / 读缓存：GET /api/link-metadata?url=...（&refresh=1 强制跳过失败缓存重抓） */
linkMetadata.get("/link-metadata", requireScope("memos:read"), async (c) => {
  const url = c.req.query("url")?.trim();
  if (!url) return c.json({ error: "缺少 url 参数" }, 400);
  const origin = new URL(c.req.url).origin;
  const forceRefresh = c.req.query("refresh") === "1";
  const metadata = await getLinkMetadata(c.env.DB, url, { excludeOrigin: origin, forceRefresh });
  return c.json({ metadata });
});

/** 批量链接抓取 / 读缓存：POST /api/link-metadata/batch */
linkMetadata.post("/link-metadata/batch", requireScope("memos:read"), async (c) => {
  const body = await c.req.json<{ urls?: unknown }>().catch(() => ({ urls: undefined }));
  if (!Array.isArray(body.urls)) return c.json({ error: "urls 必须是字符串数组" }, 400);
  const urls = body.urls.filter((u): u is string => typeof u === "string");
  const origin = new URL(c.req.url).origin;
  const metadata = await batchGetLinkMetadata(c.env.DB, urls, { excludeOrigin: origin });
  return c.json({ metadata });
});
