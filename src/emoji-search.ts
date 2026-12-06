import { gemoji } from "gemoji";

export interface EmojiMatch {
  name: string;
  emoji: string;
  description: string;
}

interface EmojiEntry {
  emoji: string;
  names: string[];
  tags: string[];
  description: string;
}

let entries: EmojiEntry[] | null = null;

function getEntries(): EmojiEntry[] {
  if (!entries) {
    entries = gemoji.map((item) => ({
      emoji: item.emoji,
      names: item.names,
      tags: item.tags,
      description: item.description,
    }));
  }
  return entries;
}

/**
 * 编辑器 : 自动补全搜索（独立模块，仅在首次输入 : 短代码时按需动态加载，避免全量 gemoji 元数据打入首屏包）：
 * 优先级：名称前缀匹配 > 名称包含匹配 > 标签匹配，每个 Emoji 只返回最匹配的一个短代码。
 */
export function searchEmojis(rawQuery: string, limit = 16): EmojiMatch[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [];

  const prefix: EmojiMatch[] = [];
  const contains: EmojiMatch[] = [];
  const tagged: EmojiMatch[] = [];

  for (const entry of getEntries()) {
    const exactOrPrefix = entry.names.find((n) => n.startsWith(q));
    if (exactOrPrefix) {
      prefix.push({ name: exactOrPrefix, emoji: entry.emoji, description: entry.description });
      continue;
    }
    const sub = entry.names.find((n) => n.includes(q));
    if (sub) {
      contains.push({ name: sub, emoji: entry.emoji, description: entry.description });
      continue;
    }
    if (entry.tags.some((t) => t.toLowerCase().includes(q))) {
      tagged.push({ name: entry.names[0], emoji: entry.emoji, description: entry.description });
    }
  }

  prefix.sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name));
  contains.sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name));

  return [...prefix, ...contains, ...tagged].slice(0, limit);
}
