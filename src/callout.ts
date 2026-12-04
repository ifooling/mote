/** Callout 类型元数据与解析规则：阅读态（markdown.ts）与编辑态（live-preview.ts）共用 */
export interface CalloutInfo {
  label: string;
  /** 24x24 线性 SVG 内部路径（与 Icons.tsx 同风格） */
  svg: string;
}

export const CALLOUTS: Record<string, CalloutInfo> = {
  note: {
    label: "笔记",
    svg: '<path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 1 1 3 3L7 19l-4 1 1-4Z"/>',
  },
  info: {
    label: "信息",
    svg: '<circle cx="12" cy="12" r="9"/><path d="M12 16v-4"/><circle cx="12" cy="8" r=".7" fill="currentColor" stroke="none"/>',
  },
  tip: {
    label: "提示",
    svg: '<path d="M12 3l1.7 4.6L18.3 9.3l-4.6 1.7L12 15.6l-1.7-4.6L5.7 9.3l4.6-1.7Z"/><path d="M18.2 15.2l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7Z"/>',
  },
  success: {
    label: "成功",
    svg: '<circle cx="12" cy="12" r="9"/><path d="m8.5 12.2 2.3 2.3 4.8-4.8"/>',
  },
  warning: {
    label: "警告",
    svg: '<path d="M10.3 4.4 2.7 17.5a2 2 0 0 0 1.7 3h15.2a2 2 0 0 0 1.7-3L13.7 4.4a2 2 0 0 0-3.4 0Z"/><path d="M12 9.5v4.5"/><circle cx="12" cy="17" r=".7" fill="currentColor" stroke="none"/>',
  },
  danger: {
    label: "危险",
    svg: '<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
  },
  error: {
    label: "错误",
    svg: '<circle cx="12" cy="12" r="9"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/>',
  },
  important: {
    label: "重要",
    svg: '<path d="M12 3.5 14.6 8.8l5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9Z"/>',
  },
  quote: {
    label: "引用",
    svg: '<path d="M9.5 8.5H6a2 2 0 0 0-2 2v3a2 2 0 0 0 2 2h2.5v1a2.5 2.5 0 0 1-2.5 2.5"/><path d="M19.5 8.5H16a2 2 0 0 0-2 2v3a2 2 0 0 0 2 2h2.5v1a2.5 2.5 0 0 1-2.5 2.5"/>',
  },
  example: {
    label: "示例",
    svg: '<path d="M8 6h12"/><path d="M8 12h12"/><path d="M8 18h12"/><circle cx="4.5" cy="6" r=".8" fill="currentColor" stroke="none"/><circle cx="4.5" cy="12" r=".8" fill="currentColor" stroke="none"/><circle cx="4.5" cy="18" r=".8" fill="currentColor" stroke="none"/>',
  },
};

/** 中文别名，`> [!注意]` 也能识别 */
export const CALLOUT_ALIASES: Record<string, string> = {
  笔记: "note",
  信息: "info",
  提示: "tip",
  成功: "success",
  警告: "warning",
  注意: "warning",
  危险: "danger",
  错误: "error",
  重要: "important",
  引用: "quote",
  示例: "example",
};

/** `[!type]` 或 `[!中文]`，后面可选 -/+ 折叠标记 */
export const CALLOUT_RE = /^\s*\[!([\w\u4e00-\u9fa5]+)\]([+-]?)\s*/u;

const hasOwn = Object.prototype.hasOwnProperty;

export function resolveCalloutType(raw: string): string | null {
  const key = raw.toLowerCase();
  if (hasOwn.call(CALLOUT_ALIASES, key)) return CALLOUT_ALIASES[key];
  return hasOwn.call(CALLOUTS, key) ? key : null;
}

export function createCalloutIcon(svgInner: string): HTMLSpanElement {
  const wrap = document.createElement("span");
  wrap.className = "callout-icon";
  wrap.setAttribute("aria-hidden", "true");
  wrap.innerHTML = `<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round">${svgInner}</svg>`;
  return wrap;
}

export interface ParsedCalloutLine {
  type: string;
  info: CalloutInfo;
  /** `[!` 在该行中的起始偏移 */
  markStart: number;
  /** `]` 或折叠标记 `[+-]` 之后的偏移（不含后导空格） */
  markEnd: number;
  /** 连同后导空格的结束偏移（紧接自定义标题） */
  prefixEnd: number;
  /** 该行在标记后是否写了自定义标题 */
  hasTitle: boolean;
}

const QUOTE_CALLOUT_LINE_RE = /^([ \t]*>[ \t]*)(\[![\w\u4e00-\u9fa5]+\][+-]?)([ \t]*)(.*)$/u;

/** 解析单层引用首行的 Callout 语法（与 markdown.ts 一致，未知类型返回 null） */
export function parseCalloutLine(lineText: string): ParsedCalloutLine | null {
  const m = QUOTE_CALLOUT_LINE_RE.exec(lineText);
  if (!m) return null;
  const rawType = m[2].slice(2, m[2].indexOf("]"));
  const type = resolveCalloutType(rawType);
  if (!type) return null;
  const markStart = m[1].length;
  const markEnd = markStart + m[2].length;
  const prefixEnd = markEnd + m[3].length;
  return {
    type,
    info: CALLOUTS[type],
    markStart,
    markEnd,
    prefixEnd,
    hasTitle: m[4].trim().length > 0,
  };
}
