import DOMPurify from "dompurify";

/**
 * ```mermaid 的客户端渲染。
 * markdown.ts 只负责把代码块套进 .mermaid-fig 容器，图表在挂载后按需渲染：
 * - 模块动态 import，没写图表的人不会下载 mermaid
 * - 只渲染文档里真实存在的块，主题切换时重渲染
 * - 结果按「主题 + 源码」缓存，搜索高亮导致的重渲染不会重复绘图
 */

type MermaidAPI = (typeof import("mermaid"))["default"];
type Theme = "default" | "dark";

const CACHE_LIMIT = 30;
const cache = new Map<string, string>();
let loading: Promise<MermaidAPI> | null = null;
let currentTheme: Theme | null = null;
let seq = 0;
let queue: Promise<void> = Promise.resolve();
let watching = false;
let pendingFrame = 0;

function prefersDark() {
  const attr = document.documentElement.dataset.theme;
  if (attr === "dark") return true;
  if (attr === "light") return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

function themeName(): Theme {
  return prefersDark() ? "dark" : "default";
}

function config(theme: Theme) {
  return {
    startOnLoad: false,
    // strict：节点里的 HTML 会被转义，click 事件被禁用
    securityLevel: "strict" as const,
    suppressErrorRendering: true,
    theme,
    // 用 <text> 而不是 foreignObject，便于 DOMPurify 的 SVG 白名单保留标签
    htmlLabels: false,
    fontFamily: "Inter, -apple-system, 'PingFang SC', 'Noto Sans SC', sans-serif",
  };
}

async function getMermaid(): Promise<MermaidAPI> {
  if (!loading) {
    loading = import("mermaid").then((mod) => {
      const mermaid = mod.default;
      currentTheme = themeName();
      mermaid.initialize(config(currentTheme));
      return mermaid;
    });
  }
  const mermaid = await loading;
  const theme = themeName();
  if (theme !== currentTheme) {
    currentTheme = theme;
    cache.clear();
    mermaid.initialize(config(theme));
  }
  watchTheme();
  return mermaid;
}

function sanitizeSvg(svg: string) {
  // SVG 白名单会保留 mermaid 自带的 <style>（图的配色在里面）
  return DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } });
}

/**
 * 去掉 %%{init: {...}}%% 之类的指令。
 * mermaid 会把指令里的 themeVariables 拼进 <style>，而 DOMPurify 不清洗 style 内容，
 * 这里直接拦掉，图表仍用我们 initialize 时给的主题。
 */
function stripDirectives(src: string) {
  return src.replace(/%%\{[\s\S]*?}%%/g, "").trim();
}

/** 把预存的状态标成 pending，避免 StrictMode 下重复入队 */
function claim(root: HTMLElement) {
  return Array.from(root.querySelectorAll<HTMLElement>("pre.mermaid-block:not([data-state])")).map((pre) => {
    pre.dataset.state = "pending";
    return pre;
  });
}

async function renderOne(pre: HTMLElement, mermaid: MermaidAPI) {
  const fig = pre.parentElement;
  const code = stripDirectives(pre.textContent ?? "");
  if (!fig || !code) {
    pre.dataset.state = "done";
    return;
  }
  const key = `${themeName()}\u0000${code}`;
  try {
    let svg = cache.get(key);
    if (!svg) {
      const { svg: raw } = await mermaid.render(`yaf-mermaid-${++seq}`, code);
      svg = sanitizeSvg(raw);
      cache.set(key, svg);
      if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    }
    if (!pre.isConnected) return;
    const box = document.createElement("div");
    box.className = "mermaid-svg";
    box.innerHTML = svg;
    fig.append(box);
    pre.hidden = true;
  } catch (e) {
    if (!pre.isConnected) return;
    const msg = document.createElement("div");
    msg.className = "mermaid-error";
    msg.textContent = `Mermaid 渲染失败：${(e instanceof Error ? e.message : String(e)).split("\n")[0]}`;
    fig.append(msg);
    pre.hidden = false;
  } finally {
    pre.dataset.state = "done";
  }
}

/** 渲染某个容器里还没处理的 mermaid 块；调用方通常在 effect 里 fire-and-forget */
export function hydrateMermaid(root: HTMLElement | null): Promise<void> {
  if (!root) return Promise.resolve();
  const blocks = claim(root);
  if (!blocks.length) return Promise.resolve();
  queue = queue
    .then(async () => {
      const mermaid = await getMermaid();
      for (const pre of blocks) await renderOne(pre, mermaid);
    })
    .catch(() => {
      /* 单块失败已在 renderOne 里展示，这里只保证队列不断 */
    });
  return queue;
}

/** 主题变化后清掉旧图，让已挂载的块按新主题重渲染 */
function refresh() {
  if (pendingFrame) return;
  pendingFrame = requestAnimationFrame(() => {
    pendingFrame = 0;
    const blocks = document.querySelectorAll<HTMLElement>("pre.mermaid-block[data-state]");
    if (!blocks.length) return;
    for (const pre of blocks) {
      delete pre.dataset.state;
      pre.hidden = false;
      pre.parentElement?.querySelectorAll(".mermaid-svg, .mermaid-error").forEach((el) => el.remove());
    }
    void hydrateMermaid(document.body);
  });
}

function watchTheme() {
  if (watching) return;
  watching = true;
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", refresh);
  // data-theme 由 src/theme.ts 写在 <html> 上
  new MutationObserver(refresh).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
}
