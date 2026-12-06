import { lazy, Suspense, useEffect, useState } from "react";
import { api, ApiError, type User } from "./api";
import { ConfirmHost } from "./components/ConfirmDialog";
import { ToastHost } from "./components/ToastHost";
import { usePath } from "./router";

// 按顶层路由做代码分割：公开页访客不下载编辑器、设置页与微信二维码等内部代码
const AuthScreen = lazy(() => import("./components/AuthScreen").then((m) => ({ default: m.AuthScreen })));
const Home = lazy(() => import("./components/Home").then((m) => ({ default: m.Home })));
const Settings = lazy(() => import("./components/Settings").then((m) => ({ default: m.Settings })));
const DeviceApprove = lazy(() => import("./components/DeviceApprove").then((m) => ({ default: m.DeviceApprove })));
const PublicApp = lazy(() => import("./components/PublicPages").then((m) => ({ default: m.PublicApp })));

type Phase = { kind: "loading" } | { kind: "setup"; tokenRequired: boolean } | { kind: "login" } | { kind: "app"; user: User };

function isPublicPath(path: string) {
  return path === "/explore" || path === "/explore/" || path.startsWith("/m/") || path.startsWith("/s/");
}

const PageFallback = <div className="center-screen muted">加载中…</div>;

export function App() {
  const path = usePath();
  return (
    <>
      <Suspense fallback={PageFallback}>
        {isPublicPath(path) ? <PublicApp path={path} /> : <PrivateApp path={path} />}
      </Suspense>
      <ConfirmHost />
      <ToastHost />
    </>
  );
}

function PrivateApp({ path }: { path: string }) {
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [error, setError] = useState<string | null>(null);

  async function boot() {
    setError(null);
    setPhase({ kind: "loading" });
    try {
      // 并发请求 status 与 me，消除首屏两次串行 RTT 瀑布流
      const [statusRes, meRes] = await Promise.allSettled([api.status(), api.me()]);
      if (statusRes.status === "rejected") throw statusRes.reason;
      if (statusRes.value.needsSetup) {
        return setPhase({ kind: "setup", tokenRequired: statusRes.value.setupTokenRequired });
      }
      if (meRes.status === "fulfilled") {
        setPhase({ kind: "app", user: meRes.value.user });
      } else if (meRes.reason instanceof ApiError && meRes.reason.status === 401) {
        setPhase({ kind: "login" });
      } else {
        throw meRes.reason;
      }
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setPhase({ kind: "login" });
      else setError(e instanceof Error ? e.message : String(e));
    }
  }

  useEffect(() => {
    boot();
  }, []);

  if (error) {
    return (
      <div className="center-screen">
        <div className="muted">加载失败：{error}</div>
        <button type="button" className="btn btn-ghost btn-sm" onClick={boot}>
          重试
        </button>
      </div>
    );
  }
  if (phase.kind === "loading") return PageFallback;
  if (phase.kind === "setup" || phase.kind === "login")
    return (
      <AuthScreen
        mode={phase.kind}
        setupTokenRequired={phase.kind === "setup" && phase.tokenRequired}
        onDone={boot}
      />
    );
  const logout = async () => {
    await api.logout();
    setPhase({ kind: "login" });
  };
  if (path === "/device") return <DeviceApprove />;
  if (path.startsWith("/settings")) return <Settings user={phase.user} path={path} />;
  const view = path.startsWith("/insights")
    ? "insights"
    : path.startsWith("/calendar")
      ? "calendar"
      : path.startsWith("/review")
        ? "review"
        : path.startsWith("/stats")
          ? "stats"
          : path.startsWith("/attachments")
            ? "attachments"
            : path.startsWith("/views")
              ? "views"
              : "memos";
  return <Home user={phase.user} path={path} view={view} onLogout={logout} />;
}
