// 视图模板：只使用 yaf 当前支持的字段，一键生成合法的 filter AST。
// 前端在视图编辑器和 /views 管理页复用；不涉及后端。
import type { FilterCondition, FilterNode, FilterOp, MemoFilter } from "./filter";
import { lucideIcon, type LucideIconName } from "./view-icons";

const cond = (field: FilterCondition["field"], op: FilterOp, value: FilterCondition["value"]): FilterCondition => ({
  kind: "condition",
  field,
  op,
  value,
});
const and = (...children: FilterNode[]): FilterNode => ({ kind: "and", children });
const or = (...children: FilterNode[]): FilterNode => ({ kind: "or", children });
const filter = (root: FilterNode): MemoFilter => ({ version: 1, root });

export interface ViewTemplate {
  id: string;
  title: string;
  description: string;
  icon: string;
  filter: MemoFilter;
}

function template(
  id: string,
  title: string,
  description: string,
  icon: LucideIconName,
  root: FilterNode,
): ViewTemplate {
  return { id, title, description, icon: lucideIcon(icon), filter: filter(root) };
}

export const VIEW_TEMPLATES: ViewTemplate[] = [
  template("pinned", "置顶", "只看置顶的 memo。", "pin", cond("pinned", "eq", true)),
  template("today", "今天", "今天创建的所有 memo。", "calendar", cond("created_at", "gte", "today")),
  template("recent-24h", "最近 24 小时", "过去一天里写的 memo。", "calendar", cond("created_at", "gte", "1d")),
  template("recent-7d", "最近 7 天", "这一周写下的内容。", "calendar", cond("created_at", "gte", "7d")),
  template("public", "公开笔记", "只出现在公开主页 / 分享里的 memo。", "globe", cond("visibility", "eq", "public")),
  template("private", "隐私笔记", "手动标记为隐私、默认遮挡正文的 memo。", "lock", cond("is_private", "eq", true)),
  template(
    "unfinished",
    "未完成任务",
    "带任务清单且还有未勾选条目的 memo。",
    "check-square",
    and(cond("has_task_list", "eq", true), cond("has_incomplete_tasks", "eq", true)),
  ),
  template("tasks", "带任务清单", "正文里有任务框的 memo，不管有没有完成。", "check-square", cond("has_task_list", "eq", true)),
  template(
    "link-or-code",
    "链接或代码",
    "包含链接或代码块的 memo。",
    "link",
    or(cond("has_link", "eq", true), cond("has_code", "eq", true)),
  ),
  template("images", "带图片", "正文里有图片，或附了图片文件。", "image", cond("has_image", "eq", true)),
  template("attachments", "带附件", "有任意附件的 memo（图片、语音）。", "paperclip", cond("has_attachments", "eq", true)),
  template("wechat", "微信收录", "通过微信发送进来的 memo。", "message", cond("source", "eq", "wechat")),
  template(
    "channels",
    "CLI / API / MCP 收录",
    "来自命令行、API Token 或 AI 助手的 memo。",
    "share",
    cond("source", "in", ["cli", "api", "mcp"]),
  ),
  template("tagged", "某个标签下", "把条件里的「项目」换成你的标签，支持 a/b 子树。", "tag", cond("tag", "eq", "项目")),
];

export function templateFilter(tpl: ViewTemplate): MemoFilter {
  return { version: 1, root: JSON.parse(JSON.stringify(tpl.filter.root)) as FilterNode };
}
