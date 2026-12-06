// 轻量 PWA Service Worker：仅缓存同源静态壳与哈希资源，绝不缓存 /api 与 /mcp 私有接口。
const CACHE_NAME = "mote-shell-v2";
const SHELL_URLS = ["/", "/manifest.json", "/icon.svg"];
const MAX_ASSET_ENTRIES = 120;

async function trimAssetCache(cache) {
  const keys = await cache.keys();
  const assetKeys = keys.filter((req) => new URL(req.url).pathname.startsWith("/assets/"));
  if (assetKeys.length <= MAX_ASSET_ENTRIES) return;
  const excess = assetKeys.length - MAX_ASSET_ENTRIES;
  await Promise.all(assetKeys.slice(0, excess).map((req) => cache.delete(req)));
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    caches
      .open(CACHE_NAME)
      .then((cache) => cache.addAll(SHELL_URLS))
      .catch(() => {}),
  );
  self.skipWaiting();
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener("fetch", (event) => {
  const { request } = event;
  if (request.method !== "GET") return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname === "/mcp" || url.pathname.startsWith("/mcp/")) return;

  // 带内容哈希的构建产物：缓存优先，缺失再回源写入并按上限淘汰旧产物
  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      caches.match(request).then(
        (cached) =>
          cached ||
          fetch(request).then((res) => {
            if (res.ok) {
              const copy = res.clone();
              caches
                .open(CACHE_NAME)
                .then((c) => c.put(request, copy).then(() => trimAssetCache(c)))
                .catch(() => {});
            }
            return res;
          }),
      ),
    );
    return;
  }

  // SPA 页面导航：网络优先，仅根路径刷新应用壳缓存，断网时安全回退
  if (request.mode === "navigate") {
    event.respondWith(
      fetch(request)
        .then((res) => {
          if (res.ok && url.pathname === "/") {
            const copy = res.clone();
            caches.open(CACHE_NAME).then((c) => c.put("/", copy)).catch(() => {});
          }
          return res;
        })
        .catch(() => caches.match("/").then((cached) => cached || Response.error())),
    );
  }
});
