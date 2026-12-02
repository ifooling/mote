import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

export interface ConfirmOptions {
  title: string;
  message?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  danger?: boolean;
}

interface PendingConfirm extends ConfirmOptions {
  resolve: (ok: boolean) => void;
}

type Listener = (req: PendingConfirm | null) => void;

const listeners = new Set<Listener>();
let active: PendingConfirm | null = null;

function notify() {
  for (const fn of listeners) fn(active);
}

/** 弹出应用内自定义确认框，替代浏览器原生 window.confirm */
export function confirmDialog(options: ConfirmOptions): Promise<boolean> {
  if (active) active.resolve(false);
  return new Promise<boolean>((resolve) => {
    active = { ...options, resolve };
    notify();
  });
}

function finish(ok: boolean) {
  if (!active) return;
  const cur = active;
  active = null;
  notify();
  cur.resolve(ok);
}

/** 全局确认框宿主，挂载一次在 App 根节点即可 */
export function ConfirmHost() {
  const [req, setReq] = useState<PendingConfirm | null>(active);
  const confirmBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    listeners.add(setReq);
    return () => {
      listeners.delete(setReq);
    };
  }, []);

  useEffect(() => {
    if (!req) return;
    confirmBtnRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        finish(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [req]);

  if (!req) return null;

  return createPortal(
    <div
      className="dialog-backdrop confirm-backdrop"
      role="presentation"
      onMouseDown={() => finish(false)}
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
          <button type="button" className="btn btn-ghost" onClick={() => finish(false)}>
            {req.cancelLabel ?? "取消"}
          </button>
          <button
            ref={confirmBtnRef}
            type="button"
            className={"btn " + (req.danger ? "btn-danger" : "btn-primary")}
            onClick={() => finish(true)}
          >
            {req.confirmLabel ?? "确定"}
          </button>
        </div>
      </div>
    </div>,
    document.body,
  );
}
