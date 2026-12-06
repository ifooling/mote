import { nameToEmoji } from "gemoji";

/** 匹配标准 GitHub Emoji 短代码（如 :tent:、:joy:、:+1:） */
export const EMOJI_RE = /:([a-z0-9_+-]+):/gi;

const hasOwn = Object.prototype.hasOwnProperty;

/** 按短代码名（不含冒号）查询对应的 Unicode Emoji，屏蔽原型链属性 */
export function lookupEmoji(name: string): string | undefined {
  const key = name.toLowerCase();
  return hasOwn.call(nameToEmoji, key) ? nameToEmoji[key] : undefined;
}
