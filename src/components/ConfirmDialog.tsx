import { useEffect, useRef, useState, type FormEvent } from "react";
import { createPortal } from "react-dom";

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

export interface PromptOptions {
  title: string;
  message?: string;
  placeholder?: string;
  defaultValue?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  inputType?: "text" | "password";
  /** 返回错误文案则阻止提交并就地提示 */
  validate?: (value: string) => string | null;
}

type PendingModal =
  | ({ kind: "confirm"; resolve: (ok: boolean) => void } & ConfirmOptions)
  | ({ kind: "prompt"; resolve: (value: string | null) => void } & PromptOptions);

type Listener = (req: PendingModal | null) => void;

const listeners = new Set<Listener>();
let active: PendingModal | null = null;

function notify() {
  for (const fn of listeners) fn(active);
}

function dismissActive() {
  if (!active) return;
  const cur = active;
  active = null;
  notify();
  if (cur.kind === "confirm") cur.resolve(false);
  else cur.resolve(null);
}

/** 弹出应用内自定义确认框，替代浏览器原生 window.confirm */
export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  dismissActive();
  return new Promise<boolean>((resolve) => {
    active = { kind: "confirm", ...options, resolve };
    notify();
  });
}

/** 弹出应用内自定义输入框（支持密码掩码与校验），替代浏览器原生 window.prompt */
export function promptDialog(options: PromptOptions): Promise<string | null> {
  dismissActive();
  return new Promise<string | null>((resolve) => {
    active = { kind: "prompt", ...options, resolve };
    notify();
  });
}

function finishConfirm(ok: boolean) {
  if (!active || active.kind !== "confirm") return;
  const cur = active;
  active = null;
  notify();
  cur.resolve(ok);
}

function finishPrompt(value: string | null) {
  if (!active || active.kind !== "prompt") return;
  const cur = active;
  active = null;
  notify();
  cur.resolve(value);
}

/** 全局确认 / 输入弹层宿主，挂载一次在 App 根节点即可 */
export function ConfirmHost() {
  const [req, setReq] = useState<PendingModal | null>(active);
  const [value, setValue] = useState("");
  const [error, setError] = useState<string | null>(null);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    listeners.add(setReq);
    return () => {
      listeners.delete(setReq);
    };
  }, []);

  useEffect(() => {
    if (!req) return;
    if (req.kind === "prompt") {
      setValue(req.defaultValue ?? "");
      setError(null);
      window.setTimeout(() => inputRef.current?.focus(), 0);
    } else {
      confirmBtnRef.current?.focus();
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        dismissActive();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [req]);

  if (!req) return null;

  if (req.kind === "prompt") {
    const onSubmit = (e: FormEvent) => {
      e.preventDefault();
      if (req.validate) {
        const msg = req.validate(value);
        if (msg) {
          setError(msg);
          return;
        }
      }
      finishPrompt(value);
    };

    return createPortal(
      <div
        className="dialog-backdrop confirm-backdrop"
        role="presentation"
        onMouseDown={() => finishPrompt(null)}
      >
        <form
          className="dialog confirm-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="prompt-dialog-title"
          aria-describedby={req.message ? "prompt-dialog-desc" : undefined}
          onMouseDown={(e) => e.stopPropagation()}
          onSubmit={onSubmit}
        >
          <h2 id="prompt-dialog-title">{req.title}</h2>
          {req.message && (
            <p id="prompt-dialog-desc" className="muted">
              {req.message}
            </p>
          )}
          <input
            ref={inputRef}
            className="input prompt-input"
            type={req.inputType ?? "text"}
            value={value}
            placeholder={req.placeholder}
            autoComplete={req.inputType === "password" ? "new-password" : "off"}
            onChange={(e) => {
              setValue(e.target.value);
              if (error) setError(null);
            }}
          />
          {error && <div className="form-error" role="alert">{error}</div>}
          <div className="dialog-actions">
            <button type="button" className="btn btn-ghost" onClick={() => finishPrompt(null)}>
              {req.cancelLabel ?? "取消"}
            </button>
            <button type="submit" className="btn btn-primary">
              {req.confirmLabel ?? "确定"}
            </button>
          </div>
        </form>
      </div>,
      document.body,
    );
  }

  return createPortal(
    <div
      className="dialog-backdrop confirm-backdrop"
      role="presentation"
      onMouseDown={() => finishConfirm(false)}
    >
      <div
        className="dialog confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="confirm-dialog-title"
        aria-describedby={req.message ? "confirm-dialog-desc" : undefined}
        onMouseDown={(e) => e.stopPropagation()}
      >
        <h2 id="confirm-dialog-title">{req.title}</h2>
        {req.message && (
          <p id="confirm-dialog-desc" className="muted">
            {req.message}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" className="btn btn-ghost" onClick={() => finishConfirm(false)}>
            {req.cancelLabel ?? "取消"}
          </button>
          <button
            ref={confirmBtnRef}
            type="button"
            className={"btn " + (req.danger ? "btn-danger" : "btn-primary")}
            onClick={() => finishConfirm(true)}
          >
            {req.confirmLabel ?? "确定"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
