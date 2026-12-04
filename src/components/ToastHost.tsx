import { useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { dismissToast, getToastsSnapshot, subscribeToasts } from "../toast";

/** 全局 Toast 宿主，挂载一次在 App 根节点即可 */
export function ToastHost() {
  const list = useSyncExternalStore(subscribeToasts, getToastsSnapshot, getToastsSnapshot);
  if (!list.length) return null;

  return createPortal(
    <div className="toast-host" aria-live="polite" aria-atomic="false">
      {list.map((t) => (
        <div
          key={t.id}
          className={`toast toast-${t.kind}`}
          role={t.kind === "error" ? "alert" : "status"}
          onClick={() => dismissToast(t.id)}
        >
          <span>{t.message}</span>
        </div>
      ))}
    </div>,
    document.body,
  );
}
