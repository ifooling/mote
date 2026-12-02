/**
 * 用户填写的第三方端点地址校验（洞察用的自定义 OpenAI 兼容 API）。
 * 只允许 https 公网地址：拒绝回环 / 私网 IP 字面量、`.local` / `.internal`、URL 里的账号密码，
 * 也不接受查询串和 hash —— 这些只会让请求地址变得难以理解和排查。
 */

const PRIVATE_V4 =
  /^(0|10|127)\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|^169\.254\.|^172\.(1[6-9]|2\d|3[01])\.|^192\.168\.|^198\.1[89]\.|^2(?:2[4-9]|[3-5]\d)\./;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/** 规范化成功返回去掉末尾斜杠的 URL；不合法返回 null */
export function normalizeBaseUrl(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const raw = input.trim();
  if (!raw || raw.length > 300) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.protocol !== "https:") return null;
  if (url.username || url.password) return null;
  if (url.search || url.hash) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  if (!host || !host.includes(".")) return null;
  if (host === "localhost" || host.endsWith(".localhost")) return null;
  if (host.endsWith(".local") || host.endsWith(".internal") || host.endsWith(".lan")) return null;
  // IPv6 字面量（URL 里带方括号）一律拒绝：自定义端点用不到
  if (host.startsWith("[") || host.includes(":")) return null;
  // 纯数字主机（127.1、2130706433、0x7f.0.0.1 之类的变形）：只接受规范的公网 IPv4
  if (/^[\d.]+$/.test(host) && (!IPV4.test(host) || PRIVATE_V4.test(host))) return null;
  // 顺手纠正：贴成完整端点（…/chat/completions）时去掉尾部，SDK 会自己拼
  const path = url.pathname.replace(/\/+chat\/completions\/?$/i, "");
  if (path !== url.pathname) url.pathname = path || "/";
  return url.toString().replace(/\/+$/, "");
}

/** 判断两个已规范化的 Base URL 是否同源（用于决定测试连接时能否复用已保存的 API key） */
export function sameOrigin(a: string | null | undefined, b: string | null | undefined): boolean {
  if (!a || !b) return false;
  try {
    return new URL(a).origin === new URL(b).origin;
  } catch {
    return false;
  }
}

/** 模型名：1–100 字符，不含空白；只允许常见字符，避免把邮箱之类的东西存进来 */
export function normalizeModelName(input: unknown): string | null {
  if (typeof input !== "string") return null;
  const name = input.trim();
  if (!name || name.length > 100) return null;
  return /^[A-Za-z0-9][A-Za-z0-9._:/+-]*$/.test(name) ? name : null;
}

/** API key：8–400 个可见 ASCII 字符。不限定厂商前缀，自定义端点可能是任何服务 */
export function isPlausibleApiKey(input: unknown): input is string {
  return typeof input === "string" && /^[\x21-\x7e]{8,400}$/.test(input);
}
