// 视图筛选 AST：视图保存的是可校验、可组合的过滤器，而不是某次 UI 搜索状态。
// 前端用来生成 / 展示视图，worker 用 filter-compiler 编译成 SQL。
import { FILTER_SOURCES, isDateExpr, type FilterState } from "./search-query";
import { normalizeTag } from "./tags";

export const FILTER_VERSION = 1 as const;

export type FilterField =
  | "content"
  | "title"
  | "tag"
  | "source"
  | "visibility"
  | "is_private"
  | "pinned"
  | "created_at"
  | "updated_at"
  | "has_link"
  | "has_code"
  | "has_task_list"
  | "has_incomplete_tasks"
  | "has_image"
  | "has_voice"
  | "has_attachments";

export type FilterOp =
  | "eq"
  | "neq"
  | "in"
  | "not_in"
  | "contains"
  | "starts_with"
  | "ends_with"
  | "gt"
  | "gte"
  | "lt"
  | "lte";

export type FilterValue = string | number | boolean | string[] | number[];

export interface FilterCondition {
  kind: "condition";
  field: FilterField;
  op: FilterOp;
  value: FilterValue;
}

export interface FilterGroup {
  kind: "and" | "or";
  children: FilterNode[];
}

export interface FilterNot {
  kind: "not";
  child: FilterNode;
}

export type FilterNode = FilterCondition | FilterGroup | FilterNot;

/** 视图 filter_json 的形态；version 为未来 AST 升级留余地 */
export interface MemoFilter {
  version: typeof FILTER_VERSION;
  root: FilterNode;
}

export const FILTER_VISIBILITY_VALUES = ["public", "private"] as const;

interface FieldSpec {
  kind: "text" | "tag" | "source" | "visibility" | "bool" | "date";
  ops: FilterOp[];
  label: string;
}

/** 字段白名单；validator 与后续视图编辑器共用 */
export const FILTER_FIELDS: Record<FilterField, FieldSpec> = {
  content: { kind: "text", ops: ["contains", "starts_with", "ends_with"], label: "正文" },
  title: { kind: "text", ops: ["contains", "starts_with", "ends_with"], label: "标题" },
  tag: { kind: "tag", ops: ["eq", "starts_with"], label: "标签" },
  source: { kind: "source", ops: ["eq", "neq", "in", "not_in"], label: "来源" },
  visibility: { kind: "visibility", ops: ["eq", "neq", "in", "not_in"], label: "可见性" },
  is_private: { kind: "bool", ops: ["eq"], label: "隐私" },
  pinned: { kind: "bool", ops: ["eq"], label: "置顶" },
  created_at: { kind: "date", ops: ["gt", "gte", "lt", "lte"], label: "创建时间" },
  updated_at: { kind: "date", ops: ["gt", "gte", "lt", "lte"], label: "编辑时间" },
  has_link: { kind: "bool", ops: ["eq"], label: "链接" },
  has_code: { kind: "bool", ops: ["eq"], label: "代码" },
  has_task_list: { kind: "bool", ops: ["eq"], label: "任务清单" },
  has_incomplete_tasks: { kind: "bool", ops: ["eq"], label: "未完成任务" },
  has_image: { kind: "bool", ops: ["eq"], label: "图片" },
  has_voice: { kind: "bool", ops: ["eq"], label: "语音" },
  has_attachments: { kind: "bool", ops: ["eq"], label: "附件" },
};

const MAX_DEPTH = 8;
const MAX_NODES = 100;
const MAX_CHILDREN = 20;
const MAX_STRING = 240;
const MAX_LIST = 20;

export class FilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FilterError";
  }
}

function fail(message: string): never {
  throw new FilterError(message);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function cleanList(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string");
  if (typeof value === "string") return value.split(/[\s,]+/).filter(Boolean);
  return [];
}

function parseBool(value: unknown): boolean | null {
  if (typeof value === "boolean") return value;
  const v = String(value ?? "").trim().toLowerCase();
  if (v === "true" || v === "1" || v === "yes" || v === "on") return true;
  if (v === "false" || v === "0" || v === "no" || v === "off") return false;
  return null;
}

function valueList(value: unknown): string[] {
  const list = cleanList(value);
  if (!list.length || list.length > MAX_LIST) fail("筛选值数组为空或过长");
  return list;
}

function validateCondition(raw: Record<string, unknown>): FilterCondition {
  const field = raw.field;
  if (typeof field !== "string" || !Object.prototype.hasOwnProperty.call(FILTER_FIELDS, field)) {
    fail(`不支持的筛选字段：${String(field)}`);
  }
  const spec = FILTER_FIELDS[field as FilterField];
  const op = raw.op;
  if (typeof op !== "string" || !spec.ops.includes(op as FilterOp)) {
    fail(`${spec.label}不支持操作符：${String(op)}`);
  }

  const value = raw.value;
  if (spec.kind === "bool") {
    if (typeof value !== "boolean") fail(`${spec.label}需要 true / false`);
    return { kind: "condition", field: field as FilterField, op: op as FilterOp, value };
  }
  if (spec.kind === "date") {
    if (typeof value === "number") {
      if (!Number.isFinite(value)) fail(`${spec.label}时间无效`);
      return { kind: "condition", field: field as FilterField, op: op as FilterOp, value };
    }
    if (typeof value !== "string" || !isDateExpr(value)) fail(`${spec.label}需要 YYYY-MM-DD / today / 7d 这类日期`);
    return { kind: "condition", field: field as FilterField, op: op as FilterOp, value: value.trim().toLowerCase() };
  }
  if (spec.kind === "text" || spec.kind === "tag") {
    const text = typeof value === "string" ? value.trim() : "";
    if (!text) fail(`${spec.label}不能为空`);
    if (text.length > MAX_STRING) fail(`${spec.label}过长`);
    const normalized = spec.kind === "tag" ? normalizeTag(text.replace(/^#/, "")) : text;
    if (!normalized) fail("标签不能为空");
    return { kind: "condition", field: field as FilterField, op: op as FilterOp, value: normalized };
  }

  // source / visibility
  const allowed: readonly string[] = spec.kind === "source" ? FILTER_SOURCES : FILTER_VISIBILITY_VALUES;
  const isMulti = op === "in" || op === "not_in";
  if (isMulti) {
    const list = valueList(value);
    const invalid = list.find((item) => !allowed.includes(item.toLowerCase()));
    if (invalid) fail(`${spec.label}包含不支持的值：${invalid}`);
    return {
      kind: "condition",
      field: field as FilterField,
      op: op as FilterOp,
      value: list.map((item) => item.toLowerCase()),
    };
  }
  if (typeof value !== "string" || !allowed.includes(value.toLowerCase())) {
    fail(`${spec.label}值无效：${String(value)}`);
  }
  return { kind: "condition", field: field as FilterField, op: op as FilterOp, value: value.toLowerCase() };
}

function validateNode(raw: unknown, depth: number, state: { count: number }): FilterNode {
  if (depth > MAX_DEPTH) fail(`筛选条件嵌套最多 ${MAX_DEPTH} 层`);
  if (!isRecord(raw)) fail("筛选条件格式不正确");
  state.count += 1;
  if (state.count > MAX_NODES) fail(`筛选条件最多 ${MAX_NODES} 个`);

  const kind = raw.kind;
  if (kind === "and" || kind === "or") {
    if (!Array.isArray(raw.children)) fail("筛选分组缺少 children");
    if (raw.children.length > MAX_CHILDREN) fail(`单个分组最多 ${MAX_CHILDREN} 个条件`);
    return {
      kind,
      children: raw.children.map((child) => validateNode(child, depth + 1, state)),
    };
  }
  if (kind === "not") return { kind: "not", child: validateNode(raw.child, depth + 1, state) };
  if (kind === "condition") return validateCondition(raw);
  fail(`不支持的筛选节点：${String(kind)}`);
}

/** 严格校验新提交的 filter；不兼容旧扁平结构 */
export function validateMemoFilter(raw: unknown): MemoFilter {
  if (!isRecord(raw)) fail("筛选条件格式不正确");
  if (raw.version !== undefined && raw.version !== FILTER_VERSION) fail(`不支持的筛选版本：${String(raw.version)}`);
  const rootRaw = "root" in raw ? raw.root : raw;
  return { version: FILTER_VERSION, root: validateNode(rootRaw, 0, { count: 0 }) };
}

/**
 * 读取库里已有的 filter_json：
 * - AST（有 root / kind）校验失败时退回空筛选，不能让一条坏数据把整个侧栏打挂；
 * - 旧扁平结构才走兼容转换。
 */
export function parseStoredFilter(raw: unknown): MemoFilter {
  if (raw === null || raw === undefined || raw === "") return emptyMemoFilter();
  if (!isRecord(raw)) return emptyMemoFilter();
  if ("root" in raw || "kind" in raw) {
    try {
      return validateMemoFilter(raw);
    } catch {
      return emptyMemoFilter();
    }
  }
  return legacyFilterToNode(raw);
}

export function emptyFilterNode(): FilterNode {
  return { kind: "and", children: [] };
}

export function emptyMemoFilter(): MemoFilter {
  return { version: FILTER_VERSION, root: emptyFilterNode() };
}

export function isEmptyFilterNode(node: FilterNode | null | undefined): boolean {
  if (!node) return true;
  if (node.kind === "condition") return false;
  if (node.kind === "not") return isEmptyFilterNode(node.child);
  return node.children.length === 0 || node.children.every((child) => isEmptyFilterNode(child));
}

function node(...items: (FilterNode | null | undefined)[]): FilterNode {
  const children: FilterNode[] = [];
  for (const item of items) {
    if (!item || isEmptyFilterNode(item)) continue;
    if (item.kind === "and") children.push(...item.children);
    else children.push(item);
  }
  return children.length === 0 ? emptyFilterNode() : children.length === 1 ? children[0] : { kind: "and", children };
}

export function combineFilterNodes(...items: (FilterNode | null | undefined)[]): FilterNode {
  return node(...items);
}

function tagNode(tag: string): FilterCondition {
  // 写入时已物化祖先，父标签用精确匹配就能覆盖子标签
  return { kind: "condition", field: "tag", op: "eq", value: tag };
}

function hasField(flag: string): FilterField | null {
  const map: Record<string, FilterField> = {
    link: "has_link",
    code: "has_code",
    task: "has_task_list",
    tasks: "has_task_list",
    todo: "has_task_list",
    incomplete: "has_incomplete_tasks",
    unfinished: "has_incomplete_tasks",
    image: "has_image",
    images: "has_image",
    img: "has_image",
    voice: "has_voice",
    audio: "has_voice",
    attachment: "has_attachments",
    attachments: "has_attachments",
    att: "has_attachments",
  };
  return Object.prototype.hasOwnProperty.call(map, flag) ? map[flag] : null;
}

/** 把搜索语法解析结果转成 AST；includeText=false 用于 hybrid search，把自由文本交给检索引擎 */
export function filterStateToNode(state: FilterState, opts: { includeText?: boolean } = {}): FilterNode {
  const conditions: FilterNode[] = [];
  if (opts.includeText !== false) {
    // 限制自由文本词数，防止单条 SQL 触发 D1 100 个绑定参数上限
    for (const word of state.text.trim().split(/\s+/).filter(Boolean).slice(0, 12)) {
      conditions.push({ kind: "condition", field: "content", op: "contains", value: word });
    }
  }
  for (const tag of state.tags) conditions.push(tagNode(tag));
  for (const tag of state.excludeTags ?? []) {
    conditions.push({ kind: "not", child: tagNode(tag) });
  }
  for (const word of (state.excludeWords ?? []).slice(0, 8)) {
    conditions.push({ kind: "not", child: { kind: "condition", field: "content", op: "contains", value: word } });
  }
  for (const flag of state.has) {
    const field = hasField(flag);
    if (field) conditions.push({ kind: "condition", field, op: "eq", value: true });
  }
  if (state.sources.length) {
    conditions.push({ kind: "condition", field: "source", op: "in", value: state.sources });
  }
  if (state.visibility) {
    conditions.push({ kind: "condition", field: "visibility", op: "eq", value: state.visibility });
  }
  if (state.privateOnly) conditions.push({ kind: "condition", field: "is_private", op: "eq", value: true });
  if (state.pinned !== undefined) {
    conditions.push({ kind: "condition", field: "pinned", op: "eq", value: state.pinned });
  }
  if (state.after) conditions.push({ kind: "condition", field: "created_at", op: "gte", value: state.after });
  if (state.before) conditions.push({ kind: "condition", field: "created_at", op: "lt", value: state.before });
  return combineFilterNodes(...conditions);
}

/** 旧 flat filter_json 的兼容转换；只用于读旧数据 */
export function legacyFilterToNode(raw: unknown): MemoFilter {
  if (!isRecord(raw)) return emptyMemoFilter();
  if ("root" in raw || "kind" in raw) return validateMemoFilter(raw);

  const conditions: FilterNode[] = [];
  for (const word of String(raw.q ?? raw.text ?? "").trim().split(/\s+/).filter(Boolean)) {
    conditions.push({ kind: "condition", field: "content", op: "contains", value: word });
  }
  for (const value of cleanList(raw.tags ?? raw.tag)) {
    const tag = normalizeTag(value.replace(/^#/, ""));
    if (tag) conditions.push(tagNode(tag));
  }
  for (const value of cleanList(raw.has)) {
    const field = hasField(value.toLowerCase());
    if (field) conditions.push({ kind: "condition", field, op: "eq", value: true });
  }
  const sources = cleanList(raw.sources ?? raw.source).filter((value) =>
    (FILTER_SOURCES as readonly string[]).includes(value.toLowerCase()),
  );
  if (sources.length) {
    conditions.push({ kind: "condition", field: "source", op: "in", value: sources.map((v) => v.toLowerCase()) });
  }
  const visibility = raw.visibility;
  if (visibility === "public" || visibility === "private") {
    conditions.push({ kind: "condition", field: "visibility", op: "eq", value: visibility });
  }
  if (parseBool(raw.privateOnly ?? raw.private) === true) {
    conditions.push({ kind: "condition", field: "is_private", op: "eq", value: true });
  }
  const pinned = parseBool(raw.pinned);
  if (pinned !== null) conditions.push({ kind: "condition", field: "pinned", op: "eq", value: pinned });
  if (typeof raw.after === "string" && isDateExpr(raw.after)) {
    conditions.push({ kind: "condition", field: "created_at", op: "gte", value: raw.after.trim().toLowerCase() });
  }
  if (typeof raw.before === "string" && isDateExpr(raw.before)) {
    conditions.push({ kind: "condition", field: "created_at", op: "lt", value: raw.before.trim().toLowerCase() });
  }
  return { version: FILTER_VERSION, root: combineFilterNodes(...conditions) };
}

/** hybrid search 判断：隐私视图或可能匹配隐私笔记的筛选不能走全文 / 向量索引 */
export function hasPrivateCondition(node: FilterNode | null | undefined): boolean {
  if (!node) return false;
  if (node.kind === "condition") return node.field === "is_private" && node.op === "eq" && node.value === true;
  if (node.kind === "not") {
    if (node.child.kind === "condition" && node.child.field === "is_private" && node.child.value === false) {
      return true;
    }
    return hasPrivateCondition(node.child);
  }
  return node.children.some((child) => hasPrivateCondition(child));
}

const HAS_LABEL: Partial<Record<FilterField, [string, string]>> = {
  has_link: ["含链接", "不含链接"],
  has_code: ["含代码", "不含代码"],
  has_task_list: ["含任务", "不含任务"],
  has_incomplete_tasks: ["有待办", "无待办"],
  has_image: ["含图片", "不含图片"],
  has_voice: ["含语音", "不含语音"],
  has_attachments: ["含附件", "不含附件"],
};

function describeCondition(node: FilterCondition): string {
  const spec = FILTER_FIELDS[node.field];
  const value = node.value;
  if (node.field === "content" || node.field === "title") {
    const label = node.field === "content" ? "正文" : "标题";
    if (node.op === "contains") return `${label}包含「${value}」`;
    if (node.op === "starts_with") return `${label}以「${value}」开头`;
    return `${label}以「${value}」结尾`;
  }
  if (node.field === "tag") {
    return node.op === "eq" ? `#${value}` : `#${value}/*`;
  }
  if (node.field === "source") {
    return Array.isArray(value) ? `来源 ${value.join(" / ")}` : `来源 ${value}`;
  }
  if (node.field === "visibility") {
    if (Array.isArray(value)) return `可见性 ${value.join(" / ")}`;
    return value === "public" ? "公开" : "未公开";
  }
  if (node.field === "is_private") return value === true ? "隐私" : "非隐私";
  if (node.field === "pinned") return value === true ? "置顶" : "未置顶";
  if (node.field === "created_at" || node.field === "updated_at") {
    const label = node.field === "created_at" ? "创建时间" : "编辑时间";
    const arrow = node.op === "gt" || node.op === "gte" ? "之后" : "之前";
    return `${label}${arrow} ${String(value)}`;
  }
  const labels = HAS_LABEL[node.field];
  if (labels) return value === true ? labels[0] : labels[1];
  return spec.label;
}

function describeNode(node: FilterNode): string {
  if (node.kind === "condition") return describeCondition(node);
  if (node.kind === "not") return `非 (${describeNode(node.child)})`;
  const separator = node.kind === "and" ? " 且 " : " 或 ";
  // 嵌套分组加括号，避免“a 且 b 或 c”这类读起来有歧义的摘要
  return node.children
    .map((child) => (child.kind === "condition" ? describeNode(child) : `(${describeNode(child)})`))
    .join(separator);
}

/** 视图摘要 chips；顶层 AND 拆成多行，其他组合保留表达式 */
export function describeFilter(filter: MemoFilter): string[] {
  const root = filter.root;
  if (root.kind === "and") return root.children.map(describeNode).filter(Boolean);
  if (isEmptyFilterNode(root)) return [];
  return [describeNode(root)];
}
