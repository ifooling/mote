// memo 的计算属性：写入时用这份共享解析器算一次，存进 memos.props（JSON）。
// 前端展示、搜索语法（has:image / has:task）和保存视图都只读这份结果，不再重复解析正文。
export interface MemoProps {
  /** 第一行可读文字，最多 120 字；正文只有代码 / 图片时为 null */
  title: string | null;
  has_link: boolean;
  has_code: boolean;
  has_task_list: boolean;
  has_incomplete_tasks: boolean;
  has_inline_image: boolean;
}

const TASK_RE = /(^|\n)[ \t]*[-*+][ \t]+\[([ xX])\][ \t]+/g;
const IMAGE_RE = /!\[[^\]]*\]\([^)]*\)|<img\b/i;

/** 去掉围栏代码块（连同未闭合的尾部），避免把代码里的链接 / 任务框算进属性 */
function stripFencedCode(content: string): string {
  const out: string[] = [];
  let fence: string | null = null;
  for (const line of content.split("\n")) {
    const m = line.match(/^[ \t]*(`{3,}|~{3,})/);
    if (m) {
      if (!fence) {
        fence = m[1][0];
        continue;
      }
      if (m[1][0] === fence) {
        fence = null;
        continue;
      }
    }
    if (!fence) out.push(line);
  }
  return out.join("\n");
}

function stripInlineCode(text: string): string {
  return text.replace(/`[^`\n]*`/g, " ");
}

/** 标题：取第一行可读文字，去掉 Markdown 标题 / 引用 / 列表标记 */
function extractTitle(content: string): string | null {
  for (const line of stripFencedCode(content).split("\n")) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const cleaned = trimmed
      .replace(/^#{1,6}[ \t]+/, "")
      .replace(/^>[ \t]?/, "")
      .replace(/^[-*+][ \t]+(\[[ xX]\][ \t]+)?/, "")
      .replace(/^\d+\.[ \t]+/, "")
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/[*_~`]+/g, "")
      .trim();
    if (cleaned) return cleaned.slice(0, 120);
  }
  return null;
}

export function computeMemoProps(content: string): MemoProps {
  const noFence = stripFencedCode(content);
  const prose = stripInlineCode(noFence);
  // 图片 Markdown 的地址不算「链接」；正文里的裸链接、普通 Markdown 链接都算
  const withoutImages = prose.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");

  let totalTasks = 0;
  let incomplete = 0;
  for (const m of noFence.matchAll(TASK_RE)) {
    totalTasks += 1;
    if (m[2] === " ") incomplete += 1;
  }

  return {
    title: extractTitle(content),
    has_link: /\[[^\]]*\]\([^)]+\)/.test(withoutImages) || /https?:\/\/[^\s)]+/i.test(withoutImages),
    has_code: /(^|\n)[ \t]*(`{3,}|~{3,})/.test(content) || /`[^`\n]+`/.test(content),
    has_task_list: totalTasks > 0,
    has_incomplete_tasks: incomplete > 0,
    has_inline_image: IMAGE_RE.test(prose),
  };
}

/** props 入库 / 读库时的 JSON 序列化；旧数据没有这一列时为 null */
export function parseMemoProps(raw: string | null | undefined): MemoProps | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<MemoProps> | null;
    if (!v || typeof v !== "object") return null;
    return {
      title: typeof v.title === "string" && v.title ? v.title : null,
      has_link: v.has_link === true,
      has_code: v.has_code === true,
      has_task_list: v.has_task_list === true,
      has_incomplete_tasks: v.has_incomplete_tasks === true,
      has_inline_image: v.has_inline_image === true,
    };
  } catch {
    return null;
  }
}
