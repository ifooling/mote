import { useSyncExternalStore } from "react";

/**
 * 本机显示偏好：只写 localStorage，不跟账号同步。
 * 模块级 store + useSyncExternalStore，让设置页的开关和正在渲染的列表即时同步。
 */
const COMPACT_KEY = "compact-mode";

function readCompactMode(): boolean {
  try {
    return localStorage.getItem(COMPACT_KEY) === "1";
  } catch {
    // 存储不可用时按默认处理：不折叠
    return false;
  }
}

let compactMode = readCompactMode();
const listeners = new Set<() => void>();

/** 列表里是否折叠长笔记。默认关闭：长笔记先给全文。 */
export function getCompactMode() {
  return compactMode;
}

export function setCompactMode(next: boolean) {
  if (next === compactMode) return;
  compactMode = next;
  try {
    if (next) localStorage.setItem(COMPACT_KEY, "1");
    else localStorage.removeItem(COMPACT_KEY);
  } catch {
    /* 存储不可用时只在本页生效 */
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** 订阅「长笔记折叠」偏好，切换后所有 memo 列表立即跟上 */
export function useCompactMode() {
  return useSyncExternalStore(subscribe, getCompactMode, getCompactMode);
}
