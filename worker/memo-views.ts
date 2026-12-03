// 保存视图（memo_views）：filter_json 存 shared/filter 的版本化 AST + 默认排序。
// 列表、计数、导出与预览统一走 buildFilter / filter-compiler，保证视图与搜索语法一致。
import { emptyMemoFilter, FilterError, parseStoredFilter, validateMemoFilter, type MemoFilter } from "../shared/filter";
import { BUILTIN_VIEWS, builtinView } from "./builtin-views";
import { isValidViewIcon, MAX_TEXT_ICON, MAX_VIEW_ICON, VIEW_ICON_PREFIX } from "../shared/view-icons";
import {
  buildFilter,
  isMemoSort,
  MemoError,
  type MemoSort,
  type Visibility,
} from "./memo-service";

export const MAX_VIEWS = 40;
export const MAX_VIEW_NAME = 60;

export interface MemoViewRow {
  id: string;
  user_id: string;
  name: string;
  filter_json: string;
  sort: string;
  icon?: string | null;
  position: number;
  created_at: number;
  updated_at: number;
}

export interface MemoView {
  id: string;
  name: string;
  /** emoji / 短文本 / lucide 名字；null = 前端使用默认图标 */
  icon: string | null;
  /** 内置视图不能编辑 / 删除 / 排序 */
  builtin: boolean;
  filter: MemoFilter;
  sort: MemoSort;
  position: number;
  /** 当前筛选下正常状态（未归档、不在回收站）的条数 */
  count: number;
  createdAt: number;
  updatedAt: number;
}

function builtinToView(id: string, count = 0): MemoView | null {
  const view = builtinView(id);
  if (!view) return null;
  return {
    id: view.id,
    name: view.name,
    icon: view.icon,
    builtin: true,
    filter: view.filter,
    sort: view.sort,
    position: -1,
    count,
    createdAt: 0,
    updatedAt: 0,
  };
}

function readFilter(row: MemoViewRow): MemoFilter {
  try {
    return parseStoredFilter(JSON.parse(row.filter_json));
  } catch {
    return parseStoredFilter(null);
  }
}

/** 新提交的视图筛选必须是 AST；旧扁平结构只在读取旧数据时兼容 */
export function parseViewFilterInput(raw: unknown): MemoFilter {
  // 不传 filter = 全部笔记；显式传了非法结构才报错
  if (raw === undefined || raw === null) return emptyMemoFilter();
  try {
    return validateMemoFilter(raw);
  } catch (e) {
    throw new MemoError(400, e instanceof FilterError ? e.message : "筛选条件无效");
  }
}

function toView(row: MemoViewRow, count = 0): MemoView {
  return {
    id: row.id,
    name: row.name,
    icon: row.icon ?? null,
    builtin: false,
    filter: readFilter(row),
    sort: isMemoSort(row.sort) ? row.sort : "newest",
    position: row.position,
    count,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

export async function getView(db: D1Database, userId: string, id: string): Promise<MemoView | null> {
  const builtin = builtinToView(id);
  if (builtin) return builtin;
  const row = await db
    .prepare("SELECT * FROM memo_views WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .first<MemoViewRow>();
  // 列表查询只需要筛选条件；条数由侧栏的 listViews 统一算
  return row ? toView(row) : null;
}

/** 侧栏用：按 position 排序，并顺带算每个视图的条数（批量 COUNT，减少 D1 往返） */
export async function listViews(
  db: D1Database,
  userId: string,
  visibility?: Visibility,
  tz?: number,
): Promise<MemoView[]> {
  const { results } = await db
    .prepare("SELECT * FROM memo_views WHERE user_id = ? ORDER BY position ASC, created_at ASC")
    .bind(userId)
    .all<MemoViewRow>();

  // 内置视图排在用户视图前面；两类用同一套 COUNT，保证条数口径一致
  const filters: { builtinId: string | null; row: MemoViewRow | null; filter: MemoFilter }[] = [
    ...BUILTIN_VIEWS.map((view) => ({ builtinId: view.id, row: null, filter: view.filter })),
    ...results.map((row) => ({ builtinId: null, row, filter: readFilter(row) })),
  ];
  if (!filters.length) return [];
  const counts = await db.batch<{ n: number }>(
    filters.map(({ filter }) => {
      const f = buildFilter(userId, undefined, undefined, {
        viewFilter: filter.root,
        state: "active",
        visibility,
        tz,
      });
      return db.prepare(`SELECT COUNT(*) AS n FROM memos m WHERE ${f.sql}`).bind(...f.params);
    }),
  );
  return filters
    .map((item, i) => {
      const n = counts[i]?.results?.[0]?.n ?? 0;
      if (item.builtinId) return builtinToView(item.builtinId, n);
      return item.row ? toView(item.row, n) : null;
    })
    .filter((view): view is MemoView => view !== null);
}

export function parseViewName(value: unknown): string {
  const name = String(value ?? "").trim().replace(/\s+/g, " ");
  if (!name) throw new MemoError(400, "视图名称不能为空");
  if (name.length > MAX_VIEW_NAME) throw new MemoError(400, `视图名称最多 ${MAX_VIEW_NAME} 个字`);
  return name;
}

export function parseViewSort(value: unknown): MemoSort {
  if (value === undefined || value === null || value === "") return "newest";
  if (!isMemoSort(String(value))) throw new MemoError(400, "不支持的排序方式");
  return String(value) as MemoSort;
}

/** 图标接受 emoji / 短文本，或 lucide:<name>（只允许 shared/view-icons 里的名字）；空字符串表示清除 */
export function parseViewIcon(value: unknown): string | null {
  if (value === undefined || value === null) return null;
  const icon = String(value).trim();
  if (!icon) return null;
  if (icon.length > MAX_VIEW_ICON) throw new MemoError(400, `图标最多 ${MAX_VIEW_ICON} 个字符`);
  if (/[\u0000-\u001f\u007f]/.test(icon)) throw new MemoError(400, "图标包含非法字符");
  if (!icon.startsWith(VIEW_ICON_PREFIX) && icon.length > MAX_TEXT_ICON) {
    throw new MemoError(400, `emoji / 文本图标最多 ${MAX_TEXT_ICON} 个字符`);
  }
  if (!isValidViewIcon(icon)) throw new MemoError(400, "未知的图标名称");
  return icon;
}

export async function createView(
  db: D1Database,
  userId: string,
  input: { name: unknown; filter?: unknown; sort?: unknown; icon?: unknown },
): Promise<MemoView> {
  const name = parseViewName(input.name);
  const filter = parseViewFilterInput(input.filter);
  const sort = parseViewSort(input.sort);
  const icon = parseViewIcon(input.icon);
  const existing = await db
    .prepare("SELECT COUNT(*) AS n, COALESCE(MAX(position), -1) AS max FROM memo_views WHERE user_id = ?")
    .bind(userId)
    .first<{ n: number; max: number }>();
  if ((existing?.n ?? 0) >= MAX_VIEWS) throw new MemoError(400, `最多保存 ${MAX_VIEWS} 个视图`);
  const id = crypto.randomUUID();
  const now = Date.now();
  const position = (existing?.max ?? -1) + 1;
  await db
    .prepare(
      `INSERT INTO memo_views (id, user_id, name, filter_json, sort, icon, position, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(id, userId, name, JSON.stringify(filter), sort, icon, position, now, now)
    .run();
  return {
    id,
    name,
    icon,
    builtin: false,
    filter,
    sort,
    position,
    count: 0,
    createdAt: now,
    updatedAt: now,
  };
}

export async function updateView(
  db: D1Database,
  userId: string,
  id: string,
  patch: { name?: unknown; filter?: unknown; sort?: unknown; icon?: unknown },
  visibility?: Visibility,
): Promise<MemoView> {
  const row = await db
    .prepare("SELECT * FROM memo_views WHERE id = ? AND user_id = ?")
    .bind(id, userId)
    .first<MemoViewRow>();
  if (!row) throw new MemoError(404, "视图不存在");
  const name = patch.name === undefined ? row.name : parseViewName(patch.name);
  const filter = patch.filter === undefined ? readFilter(row) : parseViewFilterInput(patch.filter);
  const sort = patch.sort === undefined ? parseViewSort(row.sort) : parseViewSort(patch.sort);
  const icon = patch.icon === undefined ? (row.icon ?? null) : parseViewIcon(patch.icon);
  const now = Date.now();
  await db
    .prepare("UPDATE memo_views SET name = ?, filter_json = ?, sort = ?, icon = ?, updated_at = ? WHERE id = ? AND user_id = ?")
    .bind(name, JSON.stringify(filter), sort, icon, now, id, userId)
    .run();
  const f = buildFilter(userId, undefined, undefined, { viewFilter: filter.root, state: "active", visibility });
  const counted = await db
    .prepare(`SELECT COUNT(*) AS n FROM memos m WHERE ${f.sql}`)
    .bind(...f.params)
    .first<{ n: number }>();
  return {
    id,
    name,
    icon,
    builtin: false,
    filter,
    sort,
    position: row.position,
    count: counted?.n ?? 0,
    createdAt: row.created_at,
    updatedAt: now,
  };
}

export async function deleteView(db: D1Database, userId: string, id: string): Promise<void> {
  const res = await db.prepare("DELETE FROM memo_views WHERE id = ? AND user_id = ?").bind(id, userId).run();
  if (!res.meta.changes) throw new MemoError(404, "视图不存在");
}

/** 侧栏上移 / 下移后重排；ids 里没出现的视图保持原有相对顺序排在后面 */
export async function reorderViews(
  db: D1Database,
  userId: string,
  ids: unknown,
  visibility?: Visibility,
  tz?: number,
): Promise<MemoView[]> {
  if (!Array.isArray(ids) || ids.some((id) => typeof id !== "string")) {
    throw new MemoError(400, "ids 必须是视图 id 数组");
  }
  const { results } = await db
    .prepare("SELECT id FROM memo_views WHERE user_id = ? ORDER BY position ASC, created_at ASC")
    .bind(userId)
    .all<{ id: string }>();
  const known = new Set(results.map((r) => r.id));
  const next: string[] = [];
  for (const id of ids as string[]) if (known.has(id) && !next.includes(id)) next.push(id);
  for (const row of results) if (!next.includes(row.id)) next.push(row.id);
  if (next.length) {
    await db.batch(
      next.map((id, i) =>
        db.prepare("UPDATE memo_views SET position = ? WHERE id = ? AND user_id = ?").bind(i, id, userId),
      ),
    );
  }
  return listViews(db, userId, visibility, tz);
}

