// 搜索语法：把「tag: / has: / is: / source: / before: / after: / pinned:」解析成结构化 token。
// 视图保存的是 shared/filter 的 AST；这里只负责把输入糖变成临时筛选状态（也供前端提示使用）。
import { normalizeTag } from "./tags";

export const FILTER_HAS = ["link", "code", "task", "incomplete", "image", "attachment", "voice"] as const;
export type FilterHas = (typeof FILTER_HAS)[number];

export const FILTER_SOURCES = ["web", "wechat", "api", "mcp", "cli"] as const;
export type FilterSource = (typeof FILTER_SOURCES)[number];

export type FilterVisibility = "public" | "private";

/** 解析 / 合并后的筛选状态；text 是剔除语法 token 后的自由文本 */
export interface FilterState {
  text: string;
  tags: string[];
  /** 排除的标签（如 -tag:归档） */
  excludeTags?: string[];
  /** 排除的关键词（如 -草稿） */
  excludeWords?: string[];
  has: FilterHas[];
  sources: FilterSource[];
  visibility?: FilterVisibility;
  privateOnly: boolean;
  pinned?: boolean;
  before?: string;
  after?: string;
}

const HAS_ALIASES: Record<string, FilterHas> = {
  link: "link",
  links: "link",
  code: "code",
  task: "task",
  tasks: "task",
  todo: "task",
  incomplete: "incomplete",
  unfinished: "incomplete",
  image: "image",
  images: "image",
  img: "image",
  attachment: "attachment",
  attachments: "attachment",
  att: "attachment",
  voice: "voice",
  audio: "voice",
};

const MAX_TEXT = 200;
const MAX_TAGS = 20;
const MAX_HAS = FILTER_HAS.length;
const MAX_SOURCES = FILTER_SOURCES.length;

function cleanList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  if (typeof value === "string") return value.split(/[\s,]+/);
  return [];
}

function parseBool(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  const v = String(value ?? "").trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes" || v === "on") return true;
  if (v === "false" || v === "0" || v === "no" || v === "off") return false;
  return null;
}

/** 日期表达式是否合法；不合法时把 token 留给全文搜索，不静默丢掉 */
export function isDateExpr(value: string): boolean {
  const v = value.trim().toLowerCase();
  if (v === "today" || v === "yesterday") return true;
  if (/^\d{1,3}[dwm]$/.test(v)) return true;
  const m = v.match(/^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/);
  if (!m) return false;
  const year = Number(m[1]);
  const month = m[2] ? Number(m[2]) : 1;
  const day = m[3] ? Number(m[3]) : 1;
  if (year < 1970 || year > 2999 || month < 1 || month > 12 || day < 1) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

const DAY_MS = 24 * 3600 * 1000;

/**
 * 把日期表达式解析成毫秒时间戳。
 * offsetMin 与 Date#getTimezoneOffset 一致（UTC - 本地，东八区是 -480），
 * 所以 YYYY-MM-DD 这类「本地日期」会落在这个时区的零点。
 */
export function resolveDateExpr(expr: string, offsetMin: number, now = Date.now()): number | null {
  const v = expr.trim().toLowerCase();
  if (!v) return null;

  const rel = v.match(/^(\d{1,3})([dwm])$/);
  if (rel) {
    const n = Number(rel[1]);
    if (rel[2] === "m") {
      const localNow = new Date(now - offsetMin * 60_000);
      return Date.UTC(localNow.getUTCFullYear(), localNow.getUTCMonth() - n, localNow.getUTCDate()) + offsetMin * 60_000;
    }
    return now - n * (rel[2] === "w" ? 7 : 1) * DAY_MS;
  }

  const local = new Date(now - offsetMin * 60_000);
  const localMidnight = (y: number, m: number, d: number) => Date.UTC(y, m - 1, d) + offsetMin * 60_000;
  if (v === "today") return localMidnight(local.getUTCFullYear(), local.getUTCMonth() + 1, local.getUTCDate());
  if (v === "yesterday") return localMidnight(local.getUTCFullYear(), local.getUTCMonth() + 1, local.getUTCDate()) - DAY_MS;

  const m = v.match(/^(\d{4})(?:-(\d{2})(?:-(\d{2}))?)?$/);
  if (!m) return null;
  return localMidnight(Number(m[1]), m[2] ? Number(m[2]) : 1, m[3] ? Number(m[3]) : 1);
}

function emptyState(): FilterState {
  return { text: "", tags: [], excludeTags: [], excludeWords: [], has: [], sources: [], privateOnly: false };
}

/** 解析搜索框内容；无法识别的 token 原样留在 text 里 */
export function parseSearchQuery(input: string | undefined | null): FilterState {
  const out = emptyState();
  const words: string[] = [];
  for (const raw of (input ?? "").trim().split(/\s+/).filter(Boolean)) {
    // 支持排除语法：-tag:xxx 或 -关键词
    if (raw.startsWith("-") && raw.length > 1) {
      const negTag = raw.match(/^-tag:(.*)$/i);
      if (negTag) {
        const tag = normalizeTag(negTag[1].replace(/^#/, ""));
        if (tag && tag.length <= 120) {
          out.excludeTags!.push(tag);
          continue;
        }
      } else if (!raw.startsWith("--") && !raw.includes(":")) {
        const excluded = raw.slice(1).trim();
        if (excluded && excluded.length <= 60) {
          out.excludeWords!.push(excluded);
          continue;
        }
      }
    }

    const m = raw.match(/^([a-zA-Z]+):(.*)$/);
    if (!m) {
      words.push(raw);
      continue;
    }
    const key = m[1].toLowerCase();
    const value = m[2].replace(/^#/, "");
    const lower = value.toLowerCase();

    if (key === "tag") {
      const tag = normalizeTag(value);
      if (tag && tag.length <= 120) {
        out.tags.push(tag);
        continue;
      }
    } else if (key === "has") {
      const flag = HAS_ALIASES[lower];
      if (flag) {
        out.has.push(flag);
        continue;
      }
    } else if (key === "source") {
      const source = FILTER_SOURCES.find((s) => s === lower);
      if (source) {
        out.sources.push(source);
        continue;
      }
    } else if (key === "is") {
      if (lower === "public") {
        out.visibility = "public";
        continue;
      }
      if (lower === "private") {
        out.visibility = "private";
        continue;
      }
      if (lower === "secret" || lower === "sensitive") {
        out.privateOnly = true;
        continue;
      }
      if (lower === "pinned") {
        out.pinned = true;
        continue;
      }
    } else if (key === "pinned") {
      const bool = value === "" ? true : parseBool(value);
      if (bool !== null) {
        out.pinned = bool;
        continue;
      }
    } else if (key === "before" || key === "after") {
      if (value && isDateExpr(value)) {
        out[key] = value.trim().toLowerCase();
        continue;
      }
    }
    words.push(raw);
  }
  out.tags = dedupe(out.tags).slice(0, MAX_TAGS);
  out.excludeTags = dedupe(out.excludeTags ?? []).slice(0, MAX_TAGS);
  out.excludeWords = dedupe(out.excludeWords ?? []).slice(0, 8);
  out.text = words.join(" ").slice(0, MAX_TEXT);
  return out;
}

function dedupe<T>(values: T[]): T[] {
  return [...new Set(values)];
}

/** 合并多组筛选（例如 保存视图 + 搜索框）；后面的标量覆盖前面的，文本与列表取并集 */
export function mergeFilters(...parts: FilterState[]): FilterState {
  const out = emptyState();
  for (const part of parts) {
    if (!part) continue;
    if (part.text.trim()) out.text = `${out.text} ${part.text}`.trim().slice(0, MAX_TEXT);
    out.tags.push(...part.tags);
    if (part.excludeTags?.length) out.excludeTags!.push(...part.excludeTags);
    if (part.excludeWords?.length) out.excludeWords!.push(...part.excludeWords);
    out.has.push(...part.has);
    out.sources.push(...part.sources);
    if (part.visibility) out.visibility = part.visibility;
    if (part.privateOnly) out.privateOnly = true;
    if (part.pinned !== undefined) out.pinned = part.pinned;
    if (part.before) out.before = part.before;
    if (part.after) out.after = part.after;
  }
  out.tags = dedupe(out.tags).slice(0, MAX_TAGS);
  out.excludeTags = dedupe(out.excludeTags ?? []).slice(0, MAX_TAGS);
  out.excludeWords = dedupe(out.excludeWords ?? []).slice(0, 8);
  out.has = dedupe(out.has).slice(0, MAX_HAS);
  out.sources = dedupe(out.sources).slice(0, MAX_SOURCES);
  return out;
}

/** 把临时标签 / 隐私等筛选收敛成 FilterState；视图 AST 见 shared/filter.ts */
export function normalizeFilter(raw: unknown): FilterState {
  const out = emptyState();
  if (!raw || typeof raw !== "object") return out;
  const r = raw as Record<string, unknown>;

  if (typeof r.q === "string") out.text = r.q.trim().slice(0, MAX_TEXT);
  else if (typeof r.text === "string") out.text = r.text.trim().slice(0, MAX_TEXT);
  // 同时接受 tags 与单个 tag，方便手写 JSON
  for (const value of cleanList(r.tags ?? r.tag)) {
    const tag = normalizeTag(value.replace(/^#/, ""));
    if (tag && tag.length <= 120 && !out.tags.includes(tag)) out.tags.push(tag);
  }
  for (const value of cleanList(r.has)) {
    const flag = HAS_ALIASES[value.toLowerCase()];
    if (flag && !out.has.includes(flag)) out.has.push(flag);
  }
  for (const value of cleanList(r.sources ?? r.source)) {
    const source = FILTER_SOURCES.find((s) => s === value.toLowerCase());
    if (source && !out.sources.includes(source)) out.sources.push(source);
  }
  if (r.visibility === "public" || r.visibility === "private") out.visibility = r.visibility;
  out.privateOnly = parseBool(r.privateOnly ?? r.private) === true;
  const pinned = r.pinned === undefined ? null : parseBool(r.pinned);
  if (pinned !== null) out.pinned = pinned;
  for (const key of ["before", "after"] as const) {
    const value = r[key];
    if (typeof value === "string" && isDateExpr(value)) out[key] = value.trim().toLowerCase();
  }
  out.tags = out.tags.slice(0, MAX_TAGS);
  out.has = out.has.slice(0, MAX_HAS);
  out.sources = out.sources.slice(0, MAX_SOURCES);
  return out;
}

/** 搜索框下方的语法提示；点一下就把示例拼进输入框 */
export const SEARCH_SYNTAX_HINTS: { label: string; value: string; title: string }[] = [
  { label: "tag:", value: "tag:", title: "按标签筛选，支持子标签：tag:读书 或 tag:a/b" },
  { label: "-tag:", value: "-tag:", title: "排除指定标签：-tag:归档" },
  { label: "has:image", value: "has:image", title: "只看带图片的 memo" },
  { label: "has:voice", value: "has:voice", title: "只看带语音附件的 memo" },
  { label: "has:attachment", value: "has:attachment", title: "只看带任意附件的 memo" },
  { label: "has:task", value: "has:task", title: "只看带任务清单的 memo" },
  { label: "has:code", value: "has:code", title: "只看带代码的 memo" },
  { label: "is:public", value: "is:public", title: "只看已公开的 memo" },
  { label: "is:secret", value: "is:secret", title: "只看手动标记为隐私的 memo" },
  { label: "source:wechat", value: "source:wechat", title: "按来源筛选：wechat / web / cli / api / mcp" },
  { label: "after:7d", value: "after:", title: "只看这个日期之后创建的 memo（支持 YYYY-MM-DD / 7d / 2w / 1m）" },
  { label: "before:", value: "before:", title: "只看这个日期之前创建的 memo" },
  { label: "pinned:", value: "pinned:", title: "只看置顶（pinned:true / pinned:false）" },
];
