/**
 * 错误信息脱敏：洞察失败原因会落库（insights.error）并直接显示在界面上，
 * 第三方 SDK 的报错里可能夹带 key、Authorization 头或带查询串的完整 URL，先洗一遍再存。
 */

const RULES: [RegExp, string][] = [
  // Authorization / Bearer 凭据，或带 = / : 的 token 字段
  [/\b(bearer|authorization)\s*[:=]?\s*[\x21-\x7e]{8,}/gi, "$1 ***"],
  [/\b(token)\s*[=:]\s*[\x21-\x7e]{8,}/gi, "$1=***"],
  // 常见厂商前缀（OpenAI/Anthropic/DeepSeek、Groq、xAI、NVIDIA、Google 等）
  [/\b(sk|xai|nvapi)-[A-Za-z0-9_-]{8,}/g, "$1-***"],
  [/\bgsk_[A-Za-z0-9_-]{8,}/g, "gsk_***"],
  [/\bAIza[0-9A-Za-z_-]{16,}/g, "AIza***"],
  // key=... / api_key=... / apiKey: ...
  [/(\b(?:api[_-]?key|apikey|access[_-]?token|secret))\s*[=:]\s*[\x21-\x7e]{4,}/gi, "$1=***"],
  // URL 里的查询串（可能带 key）与 userinfo
  [/(https?:\/\/)[^\s/@]+@/gi, "$1***@"],
  [/(https?:\/\/[^\s?]+)\?[^\s"'）)]*/gi, "$1?…"],
];

export function redactError(input: unknown, limit = 500, secrets?: (string | null | undefined)[]): string {
  let text = input instanceof Error ? input.message : String(input ?? "");
  if (secrets?.length) {
    for (const s of secrets) {
      if (s && s.length >= 6) text = text.split(s).join("***");
    }
  }
  for (const [re, to] of RULES) text = text.replace(re, to);
  text = text.replace(/\s+/g, " ").trim();
  return text.length > limit ? text.slice(0, limit) + "…" : text;
}
