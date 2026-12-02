import { gemoji, nameToEmoji } from "gemoji";

/** 匹配标准 GitHub Emoji 短代码（如 :tent:、:joy:、:+1:） */
export const EMOJI_RE = /:([a-z0-9_+-]+):/gi;

const hasOwn = Object.prototype.hasOwnProperty;

/** 按短代码名（不含冒号）查询对应的 Unicode Emoji，屏蔽原型链属性 */
export function lookupEmoji(name: string): string | undefined {
  const key = name.toLowerCase();
  return hasOwn.call(nameToEmoji, key) ? nameToEmoji[key] : undefined;
}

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

const ENTRIES: EmojiEntry[] = gemoji.map((item) => ({
  emoji: item.emoji,
  names: item.names,
  tags: item.tags,
  description: item.description,
}));

/**
 * 编辑器 : 自动补全搜索：
 * 优先级：名称前缀匹配 > 名称包含匹配 > 标签匹配，每个 Emoji 只返回最匹配的一个短代码。
 */
export function searchEmojis(rawQuery: string, limit = 16): EmojiMatch[] {
  const q = rawQuery.trim().toLowerCase();
  if (!q) return [];

  const prefix: EmojiMatch[] = [];
  const contains: EmojiMatch[] = [];
  const tagged: EmojiMatch[] = [];

  for (const entry of ENTRIES) {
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

  // 前缀匹配里把完全相等和更短的短代码排在前面（例如 :joy 优先于 :joy_cat）
  prefix.sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name));
  contains.sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name));

  return [...prefix, ...contains, ...tagged].slice(0, limit);
}
