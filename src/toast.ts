// 轻量全局 Toast 通知：替代浏览器原生 window.alert，并为复制、保存失败等操作提供非阻塞反馈。
export type ToastKind = "info" | "success" | "error";

export interface ToastItem {
  id: number;
  kind: ToastKind;
  message: string;
}

type Listener = () => void;

const MAX_TOASTS = 4;
const listeners = new Set<Listener>();
let nextId = 1;
let items: ToastItem[] = [];
const timers = new Map<number, number>();

function emit() {
  for (const fn of listeners) fn();
}

export function dismissToast(id: number) {
  const timer = timers.get(id);
  if (timer !== undefined) {
    window.clearTimeout(timer);
    timers.delete(id);
  }
  const next = items.filter((t) => t.id !== id);
  if (next.length !== items.length) {
    items = next;
    emit();
  }
}

export function showToast(message: string, kind: ToastKind = "info", durationMs?: number) {
  const text = message.trim();
  if (!text) return;
  const id = nextId++;
  const ttl = durationMs ?? (kind === "error" ? 4500 : 2800);
  const trimmed = items.length >= MAX_TOASTS ? items.slice(items.length - MAX_TOASTS + 1) : items;
  items = [...trimmed, { id, kind, message: text }];
  emit();
  if (ttl > 0 && typeof window !== "undefined") {
    timers.set(
      id,
      window.setTimeout(() => dismissToast(id), ttl),
    );
  }
}

export const toast = {
  info: (msg: string, ms?: number) => showToast(msg, "info", ms),
  success: (msg: string, ms?: number) => showToast(msg, "success", ms),
  error: (msg: string, ms?: number) => showToast(msg, "error", ms),
};

export function subscribeToasts(fn: Listener) {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

export function getToastsSnapshot(): ToastItem[] {
  return items;
}
