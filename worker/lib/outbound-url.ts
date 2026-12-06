/**
 * 出站 URL 安全校验与受限抓取：
 * 1. 洞察自定义 OpenAI 兼容端点校验（normalizeBaseUrl / sameOrigin / normalizeModelName / isPlausibleApiKey）
 * 2. 链接预览等公网出站抓取（normalizeOutboundUrl / fetchSafeOutbound）：
 *    - SSRF 防护：拒绝回环 / 私网 / CGNAT / 链路本地 / 保留 IPv4、IPv6 字面量、单段主机名与内网域名后缀；
 *    - 手动处理重定向（redirect: "manual"），逐跳复检 Location，并限制最大跳数；
 *    - 强制总耗时超时（AbortController）与流式响应体字节上限（支持命中 stopMarker 提前截断）。
 */

const PRIVATE_V4 =
  /^(0|10|127)\.|^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.|^169\.254\.|^172\.(1[6-9]|2\d|3[01])\.|^192\.0\.[02]\.|^192\.168\.|^198\.1[89]\.|^198\.51\.100\.|^203\.0\.113\.|^2(?:2[4-9]|[3-5]\d)\./;
const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

const BLOCKED_HOST_SUFFIXES = [
  ".localhost",
  ".local",
  ".internal",
  ".lan",
  ".localdomain",
  ".home.arpa",
];

const BLOCKED_EXACT_HOSTS = new Set(["localhost", "metadata.goog", "metadata.google.internal"]);

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** 校验主机名是否为可访问的公网域名或公网 IPv4（不含回环、私网、保留段与 IPv6 字面量） */
export function isSafePublicHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (!host || !host.includes(".")) return false;
  if (BLOCKED_EXACT_HOSTS.has(host)) return false;
  if (BLOCKED_HOST_SUFFIXES.some((suffix) => host.endsWith(suffix))) return false;
  // IPv6 字面量（URL 里带方括号或冒号）一律拒绝
  if (host.startsWith("[") || host.includes(":")) return false;
  // 纯数字主机（含 127.1、2130706433、0x7f.0.0.1 等变形）：只接受合法且非私网的规范 IPv4
  if (/^[\d.]+$/.test(host)) {
    if (!IPV4.test(host)) return false;
    const octets = host.split(".").map(Number);
    if (octets.some((n) => n < 0 || n > 255)) return false;
    if (PRIVATE_V4.test(host)) return false;
  }
  return true;
}

/** 允许的微信官方 / CDN 域名后缀，防止扫码重定向或下载链接被劫持到任意第三方或内网 */
const WECHAT_HOST_SUFFIXES = [".weixin.qq.com", ".qq.com", ".qpic.cn", ".wechat.com"];

export function isAllowedWechatHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/\.+$/, "");
  if (!isSafePublicHost(host)) return false;
  return WECHAT_HOST_SUFFIXES.some((s) => host === s.slice(1) || host.endsWith(s));
}

/** 规范化成功返回去掉末尾斜杠的 URL；不合法返回 null（洞察自定义端点专用，仅允许 https 且无 query/hash） */
export function normalizeBaseUrl(input: unknown, opts: { excludeOrigin?: string } = {}): string | null {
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
  if (!isSafePublicHost(url.hostname)) return null;
  if (opts.excludeOrigin && sameOrigin(url.origin, opts.excludeOrigin)) return null;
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

export interface OutboundUrlOptions {
  /** 是否允许 http://（链接预览允许公网 http/https，默认 true） */
  allowHttp?: boolean;
  /** 最大 URL 长度，默认 2048 */
  maxLength?: number;
  /** 禁止请求与当前服务同源的地址，避免 Worker 递归自请求 */
  excludeOrigin?: string;
  /** 默认仅允许标准 Web 端口（80 / 443），防止探测内网非 Web 端口 */
  allowNonStandardPort?: boolean;
}

/**
 * 校验并规范化公网出站链接（用于链接预览等网页抓取场景）：
 * - 只允许 http(s) 公网地址，拒绝账号密码、私网/回环主机及非标准端口；
 * - 去掉 hash 锚点（不影响服务端响应，也提高缓存命中率），保留 pathname 与 query。
 */
export function normalizeOutboundUrl(input: unknown, opts: OutboundUrlOptions = {}): string | null {
  if (typeof input !== "string") return null;
  const raw = input.trim();
  const maxLength = opts.maxLength ?? 2048;
  if (!raw || raw.length > maxLength) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  const allowHttp = opts.allowHttp !== false;
  if (url.protocol !== "https:" && !(allowHttp && url.protocol === "http:")) return null;
  if (url.username || url.password) return null;
  if (!opts.allowNonStandardPort && url.port !== "" && url.port !== "80" && url.port !== "443") {
    return null;
  }
  if (!isSafePublicHost(url.hostname)) return null;
  if (opts.excludeOrigin && sameOrigin(url.origin, opts.excludeOrigin)) return null;
  url.hash = "";
  const normalized = url.toString();
  return normalized.length <= maxLength ? normalized : null;
}

export interface SafeOutboundFetchOptions {
  /** 全流程总超时（毫秒，覆盖重定向与读流），默认 5000ms */
  timeoutMs?: number;
  /** 最多读取的响应体字节数，默认 256 KB */
  maxBytes?: number;
  /** 最多跟随的重定向跳数，默认 5 */
  maxRedirects?: number;
  /** 禁止请求的源（通常是当前 Worker 自身 origin） */
  excludeOrigin?: string;
  /** 允许的 Content-Type 前缀列表（小写），如 ["text/html", "application/xhtml+xml"] */
  allowedContentTypes?: readonly string[];
  /** ASCII 提前终止标记（大小写不敏感，如 "</head>"），命中后立即取消流读取 */
  stopMarker?: string;
  /** 附加请求头（不要传入敏感 Cookie 或 Authorization） */
  headers?: Record<string, string>;
}

export interface SafeOutboundResponse {
  /** 跟随重定向后的最终 URL */
  url: string;
  status: number;
  contentType: string;
  bytes: Uint8Array;
  truncated: boolean;
}

async function cancelBody(res: Response) {
  try {
    await res.body?.cancel();
  } catch {
    // 忽略取消时的流错误
  }
}

/**
 * 带 SSRF 防护、手动重定向复检、总耗时超时与流式字节上限的出站 GET 抓取。
 * 任意校验失败、非 2xx、类型不符、超时或网络异常统一返回 null，便于上层静默降级。
 */
export async function fetchSafeOutbound(
  rawUrl: string,
  opts: SafeOutboundFetchOptions = {},
): Promise<SafeOutboundResponse | null> {
  const timeoutMs = opts.timeoutMs ?? 5_000;
  const maxBytes = opts.maxBytes ?? 256 * 1024;
  const maxRedirects = opts.maxRedirects ?? 5;

  let currentUrl = normalizeOutboundUrl(rawUrl, { allowHttp: true, excludeOrigin: opts.excludeOrigin });
  if (!currentUrl) return null;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    let response: Response | null = null;
    for (let hop = 0; hop <= maxRedirects; hop += 1) {
      const res = await fetch(currentUrl, {
        method: "GET",
        redirect: "manual",
        signal: controller.signal,
        headers: {
          Accept: "text/html,application/xhtml+xml;q=0.9,*/*;q=0.8",
          "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8",
          "User-Agent": "Mozilla/5.0 (compatible; MoteLinkPreview/1.0)",
          ...opts.headers,
        },
      });

      if (REDIRECT_STATUSES.has(res.status)) {
        const location = res.headers.get("location");
        await cancelBody(res);
        if (!location || hop === maxRedirects) return null;
        let nextRaw: string;
        try {
          nextRaw = new URL(location, currentUrl).toString();
        } catch {
          return null;
        }
        const safeNext = normalizeOutboundUrl(nextRaw, { allowHttp: true, excludeOrigin: opts.excludeOrigin });
        if (!safeNext) return null;
        currentUrl = safeNext;
        continue;
      }

      response = res;
      break;
    }

    if (!response) return null;
    if (!response.ok) {
      await cancelBody(response);
      return null;
    }

    const contentType = response.headers.get("content-type") ?? "";
    const mime = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
    if (opts.allowedContentTypes?.length && !opts.allowedContentTypes.includes(mime)) {
      await cancelBody(response);
      return null;
    }

    if (!response.body) {
      return { url: currentUrl, status: response.status, contentType, bytes: new Uint8Array(0), truncated: false };
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    let truncated = false;
    const markerLower = opts.stopMarker?.toLowerCase();
    const asciiDecoder = markerLower ? new TextDecoder("latin1") : null;
    let tailWindow = "";

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        let slice = value;
        if (total + slice.byteLength > maxBytes) {
          slice = slice.subarray(0, maxBytes - total);
          truncated = true;
        }
        chunks.push(slice);
        total += slice.byteLength;

        if (truncated) {
          await reader.cancel().catch(() => {});
          break;
        }

        if (markerLower && asciiDecoder) {
          const text = asciiDecoder.decode(slice).toLowerCase();
          const combined = tailWindow + text;
          if (combined.includes(markerLower)) {
            await reader.cancel().catch(() => {});
            break;
          }
          tailWindow = combined.slice(-markerLower.length);
        }
      }
    } finally {
      reader.releaseLock();
    }

    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }

    return { url: currentUrl, status: response.status, contentType, bytes, truncated };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 流式读取 Response 字节并在超出上限时立即中断，防止缺省 Content-Length 时全量缓冲导致 Worker OOM。
 */
export async function readStreamWithLimit(res: Response, maxBytes: number): Promise<Uint8Array> {
  if (!res.body) return new Uint8Array(0);
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`response body too large (> ${maxBytes} bytes)`);
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * 自定义 AI 端点专用安全 fetch：
 * - 强制校验目标为公网 HTTPS 地址；
 * - 禁用自动跟随重定向，仅允许同源 HTTPS 重定向（最多 2 跳），防止 302 跳转内网或泄露 Authorization。
 */
export const safeAiEndpointFetch: typeof globalThis.fetch = async (input, init) => {
  const rawUrl = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
  let currentUrl = normalizeOutboundUrl(rawUrl, { allowHttp: false, allowNonStandardPort: true });
  if (!currentUrl) {
    throw new Error("自定义端点请求地址不安全或无效");
  }
  const initialOrigin = new URL(currentUrl).origin;
  const maxRedirects = 2;

  for (let hop = 0; hop <= maxRedirects; hop += 1) {
    const res =
      hop === 0 && input instanceof Request
        ? await fetch(input, { ...init, redirect: "manual" })
        : await fetch(currentUrl, { ...init, redirect: "manual" });

    if (!REDIRECT_STATUSES.has(res.status)) return res;

    const location = res.headers.get("location");
    await cancelBody(res);
    if (!location || hop === maxRedirects) {
      throw new Error("自定义端点重定向次数过多或缺少目标地址");
    }
    let nextRaw: string;
    try {
      nextRaw = new URL(location, currentUrl).toString();
    } catch {
      throw new Error("自定义端点重定向地址无效");
    }
    const safeNext = normalizeOutboundUrl(nextRaw, { allowHttp: false, allowNonStandardPort: true });
    if (!safeNext || !sameOrigin(safeNext, initialOrigin)) {
      throw new Error("自定义端点不允许跨源或非安全地址重定向");
    }
    currentUrl = safeNext;
  }
  throw new Error("自定义端点重定向失败");
};
