// 前端链接预览批量加载器（配合后端 BatchGetLinkMetadata）：
// - 将同一渲染帧内多张卡片上的 URL 自动合并为批量请求，避免列表首屏 N+1 并发；
// - 内存缓存当前会话结果（含 null 失败结果），翻页/重渲染不重复请求；
// - 任意请求失败静默记为 null，卡片不展示占位或报错，无感降级为普通链接。
import { useEffect, useRef, useState } from "react";
import { api, type LinkMetadata } from "./api";

export type LinkPreviewMode = "auth" | "public";

interface ScopeStore {
  cache: Map<string, LinkMetadata | null>;
  inflight: Set<string>;
  queued: Set<string>;
  timer: number | null;
  listeners: Map<string, Set<() => void>>;
  version: number;
}

const FLUSH_DELAY_MS = 25;
/** 认证批量大小与后端单批实时抓取上限（10）对齐，确保单次批处理全部覆盖 */
const AUTH_BATCH_SIZE = 10;
const PUBLIC_BATCH_SIZE = 20;

const stores = new Map<string, ScopeStore>();

function getStore(scopeKey: string): ScopeStore {
  let store = stores.get(scopeKey);
  if (!store) {
    store = {
      cache: new Map(),
      inflight: new Set(),
      queued: new Set(),
      timer: null,
      listeners: new Map(),
      version: 0,
    };
    stores.set(scopeKey, store);
  }
  return store;
}

function notify(store: ScopeStore, urls: Iterable<string>) {
  store.version += 1;
  const callbacks = new Set<() => void>();
  for (const url of urls) {
    const set = store.listeners.get(url);
    if (!set) continue;
    for (const cb of set) callbacks.add(cb);
  }
  for (const cb of callbacks) cb();
}

function flushScope(scopeKey: string, mode: LinkPreviewMode, shareId?: string) {
  const store = getStore(scopeKey);
  store.timer = null;
  if (store.queued.size === 0) return;

  const batchUrls = Array.from(store.queued);
  store.queued.clear();

  const chunkSize = mode === "public" ? PUBLIC_BATCH_SIZE : AUTH_BATCH_SIZE;
  for (let i = 0; i < batchUrls.length; i += chunkSize) {
    const chunk = batchUrls.slice(i, i + chunkSize);
    for (const url of chunk) store.inflight.add(url);

    const req =
      mode === "public" ? api.publicBatchLinkMetadata(chunk, shareId) : api.batchLinkMetadata(chunk);

    req
      .then((res) => {
        const map = res?.metadata ?? {};
        for (const url of chunk) {
          store.inflight.delete(url);
          store.cache.set(url, map[url] ?? null);
        }
        notify(store, chunk);
      })
      .catch(() => {
        // 静默降级：记录为 null，不弹报错、不重试刷接口
        for (const url of chunk) {
          store.inflight.delete(url);
          store.cache.set(url, null);
        }
        notify(store, chunk);
      });
  }
}

function enqueueUrls(scopeKey: string, urls: readonly string[], mode: LinkPreviewMode, shareId?: string) {
  const store = getStore(scopeKey);
  let added = false;
  for (const url of urls) {
    if (store.cache.has(url) || store.inflight.has(url) || store.queued.has(url)) continue;
    store.queued.add(url);
    added = true;
  }
  if (added && store.timer === null) {
    store.timer = window.setTimeout(() => flushScope(scopeKey, mode, shareId), FLUSH_DELAY_MS);
  }
}

function readResolved(store: ScopeStore, urls: readonly string[]): LinkMetadata[] {
  const out: LinkMetadata[] = [];
  for (const url of urls) {
    const meta = store.cache.get(url);
    if (meta) out.push(meta);
  }
  return out;
}

/**
 * 订阅一组 URL 的链接预览元数据，仅返回已解析且有有效 OG 内容的条目。
 * 加载中或抓取失败的 URL 不会出现在返回数组中，调用方直接隐藏卡片即完成静默降级。
 */
export function useLinkPreviews(
  urls: readonly string[],
  opts: { mode?: LinkPreviewMode; shareId?: string } = {},
): LinkMetadata[] {
  const mode = opts.mode ?? "auth";
  const shareId = opts.shareId;
  const scopeKey = mode === "public" ? `public:${shareId ?? ""}` : "auth";
  const urlKey = urls.join("\n");

  const [, setTick] = useState(0);
  const store = getStore(scopeKey);
  const renderVersionRef = useRef(store.version);
  renderVersionRef.current = store.version;

  useEffect(() => {
    if (!urlKey) return;
    const list = urlKey.split("\n");
    const activeStore = getStore(scopeKey);
    const onChange = () => setTick((n) => n + 1);

    for (const url of list) {
      let set = activeStore.listeners.get(url);
      if (!set) {
        set = new Set();
        activeStore.listeners.set(url, set);
      }
      set.add(onChange);
    }

    enqueueUrls(scopeKey, list, mode, shareId);
    // 防止在 render 与 effect 提交之间请求恰好完成导致漏刷
    if (activeStore.version !== renderVersionRef.current) onChange();

    return () => {
      for (const url of list) {
        const set = activeStore.listeners.get(url);
        if (!set) continue;
        set.delete(onChange);
        if (set.size === 0) activeStore.listeners.delete(url);
      }
    };
  }, [scopeKey, urlKey, mode, shareId]);

  if (!urlKey) return [];
  return readResolved(store, urls);
}
