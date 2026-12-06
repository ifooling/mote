import DOMPurify from "dompurify";

/**
 * ```mermaid 的客户端渲染。
 * markdown.ts 只负责把代码块套进 .mermaid-fig 容器，图表在挂载后按需渲染：
 * - 模块动态 import，没写图表的人不会下载 mermaid
 * - 使用 base 主题 + 与「清墨 · 素笺」三套配色及明暗模式联动的 themeVariables
 * - 结果按「配色 + 明暗 + 源码」缓存，搜索高亮导致的重渲染不会重复绘图
 * - 渲染完成后附加轻量工具角标（放大预览 / 复制源码）
 */

type MermaidAPI = (typeof import("mermaid"))["default"];
type PaletteKey = "sage" | "indigo" | "clay";
type ModeKey = "light" | "dark";
type ThemeKey = `${PaletteKey}:${ModeKey}`;

interface MermaidPalette {
  darkMode: boolean;
  background: string;
  primaryColor: string;
  primaryTextColor: string;
  primaryBorderColor: string;
  secondaryColor: string;
  secondaryTextColor: string;
  secondaryBorderColor: string;
  tertiaryColor: string;
  tertiaryTextColor: string;
  tertiaryBorderColor: string;
  lineColor: string;
  textColor: string;
  noteBkgColor: string;
  noteBorderColor: string;
  noteTextColor: string;
}

/**
 * 与 src/styles.css 中三套配色（松烟素笺 / 青岚靛墨 / 陶釉暖茶）× 亮暗模式精确对齐的 Hex 色表。
 * Mermaid 的 khroma 颜色运算仅支持明确色值（不能直接传 CSS var() / color-mix()）。
 */
const MERMAID_PALETTES: Record<ThemeKey, MermaidPalette> = {
  "sage:light": {
    darkMode: false,
    background: "#f5f3ee",
    primaryColor: "#ebf4f0",
    primaryTextColor: "#1e2320",
    primaryBorderColor: "#76a797",
    secondaryColor: "#ffffff",
    secondaryTextColor: "#1e2320",
    secondaryBorderColor: "#cfcbb9",
    tertiaryColor: "#f9f8f5",
    tertiaryTextColor: "#484e4a",
    tertiaryBorderColor: "#d6d2c6",
    lineColor: "#7c8580",
    textColor: "#484e4a",
    noteBkgColor: "#fbf5e6",
    noteBorderColor: "#dec58b",
    noteTextColor: "#3c3424",
  },
  "indigo:light": {
    darkMode: false,
    background: "#f3f5f8",
    primaryColor: "#edf1fc",
    primaryTextColor: "#181c24",
    primaryBorderColor: "#8496d6",
    secondaryColor: "#ffffff",
    secondaryTextColor: "#181c24",
    secondaryBorderColor: "#cfd5e2",
    tertiaryColor: "#f7f8fa",
    tertiaryTextColor: "#444b58",
    tertiaryBorderColor: "#cfd5e2",
    lineColor: "#7a8396",
    textColor: "#444b58",
    noteBkgColor: "#fbf5e6",
    noteBorderColor: "#dec58b",
    noteTextColor: "#3c3424",
  },
  "clay:light": {
    darkMode: false,
    background: "#f6f1ea",
    primaryColor: "#f8ede7",
    primaryTextColor: "#251f1b",
    primaryBorderColor: "#cd927d",
    secondaryColor: "#ffffff",
    secondaryTextColor: "#251f1b",
    secondaryBorderColor: "#d7cbbf",
    tertiaryColor: "#faf7f2",
    tertiaryTextColor: "#524840",
    tertiaryBorderColor: "#d7cbbf",
    lineColor: "#8b7f74",
    textColor: "#524840",
    noteBkgColor: "#fbf4e3",
    noteBorderColor: "#dec38a",
    noteTextColor: "#3c3324",
  },
  "sage:dark": {
    darkMode: true,
    background: "#222321",
    primaryColor: "#1e2e29",
    primaryTextColor: "#efede7",
    primaryBorderColor: "#4b8e78",
    secondaryColor: "#282a27",
    secondaryTextColor: "#efede7",
    secondaryBorderColor: "#3e423c",
    tertiaryColor: "#1a1b1a",
    tertiaryTextColor: "#c2c0b9",
    tertiaryBorderColor: "#3a3d38",
    lineColor: "#8b9089",
    textColor: "#c2c0b9",
    noteBkgColor: "#2d281e",
    noteBorderColor: "#756035",
    noteTextColor: "#efe7d6",
  },
  "indigo:dark": {
    darkMode: true,
    background: "#1f232c",
    primaryColor: "#1e2538",
    primaryTextColor: "#eef0f5",
    primaryBorderColor: "#6378cf",
    secondaryColor: "#252a35",
    secondaryTextColor: "#eef0f5",
    secondaryBorderColor: "#3c4455",
    tertiaryColor: "#161920",
    tertiaryTextColor: "#bfc5d2",
    tertiaryBorderColor: "#373e4d",
    lineColor: "#8891a4",
    textColor: "#bfc5d2",
    noteBkgColor: "#2d281e",
    noteBorderColor: "#756035",
    noteTextColor: "#efe7d6",
  },
  "clay:dark": {
    darkMode: true,
    background: "#26221e",
    primaryColor: "#30231e",
    primaryTextColor: "#f2ece4",
    primaryBorderColor: "#b56c52",
    secondaryColor: "#2d2823",
    secondaryTextColor: "#f2ece4",
    secondaryBorderColor: "#463e37",
    tertiaryColor: "#1d1a17",
    tertiaryTextColor: "#c7beb4",
    tertiaryBorderColor: "#433c35",
    lineColor: "#988d82",
    textColor: "#c7beb4",
    noteBkgColor: "#30291e",
    noteBorderColor: "#7a6439",
    noteTextColor: "#f0e7d8",
  },
};

const CACHE_LIMIT = 30;
const cache = new Map<string, string>();
let loading: Promise<MermaidAPI> | null = null;
let currentTheme: ThemeKey | null = null;
let seq = 0;
let queue: Promise<void> = Promise.resolve();
let watching = false;
let pendingFrame = 0;
let lightboxEl: HTMLDivElement | null = null;

function prefersDark() {
  const attr = document.documentElement.dataset.theme;
  if (attr === "dark") return true;
  if (attr === "light") return false;
  return window.matchMedia("(prefers-color-scheme: dark)").matches;
}

function currentPalette(): PaletteKey {
  const p = document.documentElement.dataset.palette;
  return p === "indigo" || p === "clay" ? p : "sage";
}

function themeKey(): ThemeKey {
  return `${currentPalette()}:${prefersDark() ? "dark" : "light"}`;
}

function config(key: ThemeKey) {
  const p = MERMAID_PALETTES[key];
  return {
    startOnLoad: false,
    // strict：节点里的 HTML 会被转义，click 事件被禁用
    securityLevel: "strict" as const,
    suppressErrorRendering: true,
    theme: "base" as const,
    // 用 <text> 而不是 foreignObject，便于 DOMPurify 的 SVG 白名单保留标签
    htmlLabels: false,
    flowchart: {
      curve: "basis" as const,
      padding: 14,
      nodeSpacing: 44,
      rankSpacing: 46,
    },
    fontFamily: "Inter, -apple-system, 'PingFang SC', 'Noto Sans SC', sans-serif",
    themeVariables: {
      darkMode: p.darkMode,
      background: p.background,
      fontFamily: "Inter, -apple-system, 'PingFang SC', 'Noto Sans SC', sans-serif",
      fontSize: "14px",
      primaryColor: p.primaryColor,
      primaryTextColor: p.primaryTextColor,
      primaryBorderColor: p.primaryBorderColor,
      secondaryColor: p.secondaryColor,
      secondaryTextColor: p.secondaryTextColor,
      secondaryBorderColor: p.secondaryBorderColor,
      tertiaryColor: p.tertiaryColor,
      tertiaryTextColor: p.tertiaryTextColor,
      tertiaryBorderColor: p.tertiaryBorderColor,
      mainBkg: p.primaryColor,
      nodeBorder: p.primaryBorderColor,
      nodeTextColor: p.primaryTextColor,
      clusterBkg: p.tertiaryColor,
      clusterBorder: p.tertiaryBorderColor,
      titleColor: p.primaryTextColor,
      lineColor: p.lineColor,
      defaultLinkColor: p.lineColor,
      textColor: p.textColor,
      edgeLabelBackground: p.background,
      actorBkg: p.primaryColor,
      actorBorder: p.primaryBorderColor,
      actorTextColor: p.primaryTextColor,
      actorLineColor: p.lineColor,
      signalColor: p.lineColor,
      signalTextColor: p.textColor,
      labelBoxBkgColor: p.secondaryColor,
      labelBoxBorderColor: p.secondaryBorderColor,
      labelTextColor: p.primaryTextColor,
      noteBkgColor: p.noteBkgColor,
      noteBorderColor: p.noteBorderColor,
      noteTextColor: p.noteTextColor,
    },
  };
}

async function getMermaid(): Promise<MermaidAPI> {
  if (!loading) {
    loading = import("mermaid")
      .then((mod) => {
        const mermaid = mod.default;
        currentTheme = themeKey();
        mermaid.initialize(config(currentTheme));
        return mermaid;
      })
      .catch((err) => {
        // 网络抖动或 chunk 加载失败时清空缓存，允许后续重试
        loading = null;
        throw err;
      });
  }
  const mermaid = await loading;
  const key = themeKey();
  if (key !== currentTheme) {
    currentTheme = key;
    cache.clear();
    mermaid.initialize(config(key));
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

/** 弹窗全屏放大预览 Mermaid SVG */
function openLightbox(svgHtml: string) {
  closeLightbox();
  const backdrop = document.createElement("div");
  backdrop.className = "lightbox mermaid-lightbox";
  backdrop.setAttribute("role", "dialog");
  backdrop.setAttribute("aria-modal", "true");
  backdrop.setAttribute("aria-label", "Mermaid 图表预览");

  const stage = document.createElement("div");
  stage.className = "mermaid-lightbox-stage";
  stage.innerHTML = svgHtml;
  stage.addEventListener("click", (e) => e.stopPropagation());

  const closeBtn = document.createElement("button");
  closeBtn.type = "button";
  closeBtn.className = "mermaid-lightbox-close";
  closeBtn.textContent = "关闭";
  closeBtn.setAttribute("aria-label", "关闭预览");
  closeBtn.addEventListener("click", closeLightbox);

  backdrop.append(stage, closeBtn);
  backdrop.addEventListener("click", closeLightbox);
  document.body.append(backdrop);
  lightboxEl = backdrop;
  window.addEventListener("keydown", onLightboxKey);
}

function onLightboxKey(e: KeyboardEvent) {
  if (e.key === "Escape") closeLightbox();
}

function closeLightbox() {
  if (!lightboxEl) return;
  lightboxEl.remove();
  lightboxEl = null;
  window.removeEventListener("keydown", onLightboxKey);
}

/** 构建图表右上角的轻工具条（放大 / 复制源码） */
function createToolbar(svgHtml: string) {
  const bar = document.createElement("div");
  bar.className = "mermaid-actions";

  const zoomBtn = document.createElement("button");
  zoomBtn.type = "button";
  zoomBtn.className = "mermaid-btn mermaid-zoom";
  zoomBtn.textContent = "放大";
  zoomBtn.setAttribute("aria-label", "放大查看图表");
  zoomBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    openLightbox(svgHtml);
  });

  const copyBtn = document.createElement("button");
  copyBtn.type = "button";
  copyBtn.className = "mermaid-btn mermaid-copy";
  copyBtn.textContent = "复制";
  copyBtn.setAttribute("aria-label", "复制 Mermaid 源码");

  bar.append(zoomBtn, copyBtn);
  return bar;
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
  const key = `${themeKey()}\u0000${code}`;
  try {
    let svg = cache.get(key);
    if (!svg) {
      const { svg: raw } = await mermaid.render(`mote-mermaid-${++seq}`, code);
      svg = sanitizeSvg(raw);
      cache.set(key, svg);
      if (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    }
    if (!pre.isConnected) return;
    const box = document.createElement("div");
    box.className = "mermaid-svg";
    box.innerHTML = svg;
    fig.append(box, createToolbar(svg));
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

/** 主题或配色变化后清掉旧图，让已挂载的块按新主题重渲染 */
function refresh() {
  if (pendingFrame) return;
  pendingFrame = requestAnimationFrame(() => {
    pendingFrame = 0;
    const blocks = document.querySelectorAll<HTMLElement>("pre.mermaid-block[data-state]");
    if (!blocks.length) return;
    for (const pre of blocks) {
      delete pre.dataset.state;
      pre.hidden = false;
      pre.parentElement?.querySelectorAll(".mermaid-svg, .mermaid-actions, .mermaid-error").forEach((el) => el.remove());
    }
    void hydrateMermaid(document.body);
  });
}

function watchTheme() {
  if (watching) return;
  watching = true;
  window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", refresh);
  // data-theme / data-palette 由 src/theme.ts 写在 <html> 上
  new MutationObserver(refresh).observe(document.documentElement, {
    attributes: true,
    attributeFilter: ["data-theme", "data-palette"],
  });
}
