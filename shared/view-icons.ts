// 视图图标：emoji / 短文本，或 lucide:<name>（只允许这组名字，前后端共用校验）。
// 前端把名字映射到内置 SVG 图标，后端只校验格式，不需要图标库。
export const VIEW_ICON_PREFIX = "lucide:";

export const LUCIDE_ICON_NAMES = [
  "notes",
  "tag",
  "archive",
  "lock",
  "image",
  "chart",
  "calendar",
  "pin",
  "search",
  "code",
  "link",
  "check-square",
  "file",
  "globe",
  "compass",
  "diamond",
  "sparkles",
  "user",
  "mic",
  "share",
  "message",
  "paperclip",
] as const;

export type LucideIconName = (typeof LUCIDE_ICON_NAMES)[number];

/** 图标选择器的中文名；搜索和 tooltip 共用 */
export const LUCIDE_ICON_LABELS: Record<LucideIconName, string> = {
  notes: "笔记",
  tag: "标签",
  archive: "归档",
  lock: "锁",
  image: "图片",
  chart: "图表",
  calendar: "日历",
  pin: "置顶",
  search: "搜索",
  code: "代码",
  link: "链接",
  "check-square": "任务",
  file: "文件",
  globe: "地球",
  compass: "指南针",
  diamond: "菱形",
  sparkles: "灵感",
  user: "用户",
  mic: "麦克风",
  share: "分享",
  message: "消息",
  paperclip: "附件",
};

/** emoji / 短文本的最大长度；lucide 名字单独校验 */
export const MAX_TEXT_ICON = 16;
export const MAX_VIEW_ICON = VIEW_ICON_PREFIX.length + 20;

export type ViewIconValue =
  | { kind: "lucide"; name: LucideIconName }
  | { kind: "text"; text: string };

export function lucideIcon(name: LucideIconName): string {
  return VIEW_ICON_PREFIX + name;
}

export function parseViewIconValue(value: string | null | undefined): ViewIconValue | null {
  const icon = (value ?? "").trim();
  if (!icon) return null;
  if (icon.startsWith(VIEW_ICON_PREFIX)) {
    const name = icon.slice(VIEW_ICON_PREFIX.length);
    const known = LUCIDE_ICON_NAMES.find((n) => n === name);
    return known ? { kind: "lucide", name: known } : null;
  }
  return { kind: "text", text: icon };
}

/** 图标在 UI 上是否可以直接展示（非法 / 未知名字当作没有图标） */
export function isValidViewIcon(value: string | null | undefined): boolean {
  const icon = (value ?? "").trim();
  if (!icon) return false;
  if (icon.startsWith(VIEW_ICON_PREFIX)) return Boolean(parseViewIconValue(icon));
  return icon.length <= MAX_TEXT_ICON;
}
