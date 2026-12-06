// 把 shared/filter 的 AST 编译成 SQLite / D1 的 WHERE 片段。
// 所有值继续走占位符绑定；字段、操作符由 shared/filter 的 validator 白名单约束。
import { resolveDateExpr } from "../shared/search-query";
import type { FilterCondition, FilterNode, FilterOp } from "../shared/filter";

/** 隐私 memo 的可公开文本；内容搜索与私密视图都走这里 */
export const MASKED_SQL =
  "(CASE WHEN m.is_private = 1 THEN COALESCE(m.masked_content, '••••') ELSE m.content END)";

const TITLE_SQL =
  "(CASE WHEN m.is_private = 1 THEN NULL WHEN json_valid(m.props) THEN json_extract(m.props, '$.title') ELSE NULL END)";

type CompileOptions = { tz?: number; now?: number };

export function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, (m) => "\\" + m);
}

function likePattern(op: FilterOp, value: string): string {
  const escaped = escapeLike(value);
  if (op === "contains") return `%${escaped}%`;
  if (op === "starts_with") return `${escaped}%`;
  return `%${escaped}`;
}

function propFlag(field: string): string {
  return `(CASE WHEN json_valid(m.props) THEN json_extract(m.props, '$.${field}') ELSE 0 END)`;
}

function timeValue(value: unknown, opts: CompileOptions): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  const ts = resolveDateExpr(String(value ?? ""), opts.tz ?? 0, opts.now ?? Date.now());
  if (ts === null) throw new Error(`无效日期：${String(value)}`);
  return ts;
}

function boolOp(expr: string, value: unknown): string {
  return `${expr} = ${value === true ? 1 : 0}`;
}

function cmpOp(op: FilterOp, column: string, params: unknown[], value: unknown): string {
  switch (op) {
    case "eq":
      params.push(value);
      return `${column} = ?`;
    case "neq":
      params.push(value);
      return `${column} <> ?`;
    case "in":
    case "not_in": {
      const values = Array.isArray(value) ? value : [value];
      params.push(...values);
      return `${column} ${op === "in" ? "IN" : "NOT IN"} (${values.map(() => "?").join(", ")})`;
    }
    case "gt":
      params.push(value);
      return `${column} > ?`;
    case "gte":
      params.push(value);
      return `${column} >= ?`;
    case "lt":
      params.push(value);
      return `${column} < ?`;
    case "lte":
      params.push(value);
      return `${column} <= ?`;
    default:
      throw new Error(`字段不支持操作符：${op}`);
  }
}

function compileCondition(node: FilterCondition, params: unknown[], opts: CompileOptions): string {
  const { field, op, value } = node;

  if (field === "content" || field === "title") {
    const target = field === "content" ? MASKED_SQL : TITLE_SQL;
    params.push(likePattern(op, String(value)));
    return `(${target} LIKE ? ESCAPE '\\')`;
  }

  if (field === "tag") {
    // 祖先标签已物化进 memo_tags，eq 与 prefix 均直接按精确等值命中 idx_memo_tags_user_tag 索引
    params.push(String(value));
    return `EXISTS (SELECT 1 FROM memo_tags t WHERE t.memo_id = m.id AND t.tag = ?)`;
  }

  if (field === "source") {
    return `(${cmpOp(op, "m.source", params, value)})`;
  }
  if (field === "visibility") {
    return `(${cmpOp(op, "m.visibility", params, value)})`;
  }
  if (field === "is_private" || field === "pinned") {
    if (field === "is_private") return boolOp("m.is_private", value);
    return value === true ? "m.pinned_at IS NOT NULL" : "m.pinned_at IS NULL";
  }
  if (field === "created_at" || field === "updated_at") {
    const column = field === "created_at" ? "m.created_at" : "m.updated_at";
    return `(${cmpOp(op, column, params, timeValue(value, opts))})`;
  }

  if (field === "has_attachments") {
    const exists = "EXISTS (SELECT 1 FROM attachments a WHERE a.memo_id = m.id)";
    return value === true ? exists : `NOT ${exists}`;
  }
  if (field === "has_voice") {
    const exists = "EXISTS (SELECT 1 FROM attachments a WHERE a.memo_id = m.id AND a.kind = 'voice')";
    return value === true ? exists : `NOT ${exists}`;
  }
  if (field === "has_image") {
    const exists = "EXISTS (SELECT 1 FROM attachments a WHERE a.memo_id = m.id AND a.kind = 'image')";
    const flag = propFlag("has_inline_image");
    return value === true ? `(${exists} OR ${flag} = 1)` : `NOT (${exists} OR ${flag} = 1)`;
  }
  if (field === "has_link" || field === "has_code" || field === "has_task_list" || field === "has_incomplete_tasks") {
    return boolOp(propFlag(field), value);
  }

  throw new Error(`未知筛选字段：${String(field)}`);
}

function compileNode(node: FilterNode, params: unknown[], opts: CompileOptions): string {
  if (node.kind === "and" || node.kind === "or") {
    const parts = node.children
      .map((child) => compileNode(child, params, opts))
      .filter(Boolean);
    if (!parts.length) return "";
    return `(${parts.join(node.kind === "and" ? " AND " : " OR ")})`;
  }
  if (node.kind === "not") {
    const child = compileNode(node.child, params, opts);
    return child ? `NOT (${child})` : "";
  }
  return compileCondition(node, params, opts);
}

/** 空 AST 返回空 SQL；调用方可以据此跳过 WHERE 拼接 */
export function compileFilter(node: FilterNode, opts: CompileOptions = {}): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const sql = compileNode(node, params, opts);
  return { sql, params };
}
