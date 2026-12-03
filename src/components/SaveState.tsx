import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 全站统一的保存状态与反馈：
 * - 单值开关 / 单选 → useSaveState().run(...)：即时保存，失败回滚，就近提示。
 * - 多字段组合 → useSaveState() + <SaveBar>：显式保存，dirty 才可点。
 * - 连续操作 → useSaveState().enqueue(...)：串行执行，后到响应不会覆盖先到响应。
 */

const DEFAULT_SAVED_TEXT = "已保存";

export interface RunOptions<T> {
  /** 成功提示文案，可传函数按返回值拼装 */
  savedText?: string | ((result: T) => string);
  /** 成功提示停留时长，默认 1800ms */
  holdMs?: number;
}

export interface SaveState {
  /** 有请求在执行（并发用计数，串行时不会被提前清掉） */
  busy: boolean;
  /** 刚刚保存成功，holdMs 后自动消失 */
  saved: boolean;
  /** 成功提示文案 */
  savedText: string;
  error: string | null;
  /** 执行一次保存；失败时把错误留在 error 里，不抛给调用方，返回 undefined */
  run: <T>(fn: () => Promise<T>, options?: RunOptions<T>) => Promise<T | undefined>;
  /** 串行执行，用于即时保存的连续点击 / 连续输入 */
  enqueue: <T>(fn: () => Promise<T>, options?: RunOptions<T>) => Promise<T | undefined>;
  /** 写入前端校验错误（例如密码长度不合法） */
  fail: (message: string) => void;
  /** 别处（如弹窗）已完成保存时，直接展示成功文案 */
  notify: (text: string, holdMs?: number) => void;
  clearError: () => void;
}

export function useSaveState(defaultHoldMs = 1800): SaveState {
  const [busyCount, setBusyCount] = useState(0);
  const [saved, setSaved] = useState(false);
  const [savedText, setSavedText] = useState(DEFAULT_SAVED_TEXT);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<number | null>(null);
  const tail = useRef<Promise<unknown>>(Promise.resolve());

  useEffect(
    () => () => {
      if (timer.current !== null) window.clearTimeout(timer.current);
    },
    [],
  );

  const exec = useCallback(
    async <T,>(fn: () => Promise<T>, options?: RunOptions<T>): Promise<T | undefined> => {
      setBusyCount((n) => n + 1);
      setSaved(false);
      setError(null);
      try {
        const result = await fn();
        const custom = options?.savedText;
        setSavedText(typeof custom === "function" ? custom(result) : (custom ?? DEFAULT_SAVED_TEXT));
        setSaved(true);
        if (timer.current !== null) window.clearTimeout(timer.current);
        timer.current = window.setTimeout(() => setSaved(false), options?.holdMs ?? defaultHoldMs);
        return result;
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
        return undefined;
      } finally {
        setBusyCount((n) => n - 1);
      }
    },
    [defaultHoldMs],
  );

  const run = useCallback(
    <T,>(fn: () => Promise<T>, options?: RunOptions<T>) => exec(fn, options),
    [exec],
  );

  const enqueue = useCallback(
    <T,>(fn: () => Promise<T>, options?: RunOptions<T>): Promise<T | undefined> => {
      const next = tail.current.then(() => exec(fn, options));
      tail.current = next;
      return next;
    },
    [exec],
  );

  const fail = useCallback((message: string) => {
    setSaved(false);
    setError(message);
  }, []);

  const notify = useCallback(
    (message: string, hold?: number) => {
      setError(null);
      setSavedText(message);
      setSaved(true);
      if (timer.current !== null) window.clearTimeout(timer.current);
      timer.current = window.setTimeout(() => setSaved(false), hold ?? defaultHoldMs);
    },
    [defaultHoldMs],
  );

  const clearError = useCallback(() => setError(null), []);

  return { busy: busyCount > 0, saved, savedText, error, run, enqueue, fail, notify, clearError };
}

/** 保存中 / 已保存：用于即时保存的控件旁，也用于卡片右上角 */
export function SaveStatus({ state }: { state: SaveState }) {
  if (state.busy) return <span className="muted small">保存中…</span>;
  if (state.saved) return <span className="form-ok">{state.savedText}</span>;
  return null;
}

/** 失败提示：放在操作所在的卡片内，不要提到页面顶部 */
export function SaveError({ state }: { state: SaveState }) {
  if (!state.error) return null;
  return <div className="form-error">{state.error}</div>;
}

/** 多字段表单的保存栏：只有改动过才可点，未保存时有明确标记 */
export function SaveBar({
  state,
  dirty,
  onSave,
  label = "保存设置",
  disabled = false,
}: {
  state: SaveState;
  dirty: boolean;
  onSave: () => void;
  label?: string;
  disabled?: boolean;
}) {
  return (
    <div className="card-actions">
      <button type="button" className="btn btn-primary" onClick={onSave} disabled={disabled || state.busy || !dirty}>
        {state.busy ? "保存中…" : label}
      </button>
      {!state.busy && !state.saved && dirty && <span className="muted small">有未保存的修改</span>}
      {!state.busy && state.saved && <span className="form-ok">{state.savedText}</span>}
    </div>
  );
}
