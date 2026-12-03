import { useEffect, useState } from "react";
import { api, ApiError, type User } from "./api";
import { AuthScreen } from "./components/AuthScreen";
import { ConfirmHost } from "./components/ConfirmDialog";
import { Home } from "./components/Home";
import { Settings } from "./components/Settings";
import { DeviceApprove } from "./components/DeviceApprove";
import { PublicApp } from "./components/PublicPages";
import { usePath } from "./router";

type Phase = { kind: "loading" } | { kind: "setup"; tokenRequired: boolean } | { kind: "login" } | { kind: "app"; user: User };

function isPublicPath(path: string) {
  return path === "/explore" || path === "/explore/" || path.startsWith("/m/") || path.startsWith("/s/");
}

export function App() {
  const path = usePath();
  return (
    <>
      {isPublicPath(path) ? <PublicApp path={path} /> : <PrivateApp path={path} />}
      <ConfirmHost />
    </>
  );
}

function PrivateApp({ path }: { path: string }) {
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [error, setError] = useState<string | null>(null);

  async function boot() {
    try {
      const status = await api.status();
      if (status.needsSetup) return setPhase({ kind: "setup", tokenRequired: status.setupTokenRequired });
      const { user } = await api.me();
      setPhase({ kind: "app", user });
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) setPhase({ kind: "login" });
      else setError(e instanceof Error ? e.message : String(e));
    }
  }

  useEffect(() => {
    boot();
  }, []);

  if (error) return <div className="center-screen muted">加载失败：{error}</div>;
  if (phase.kind === "loading") return <div className="center-screen muted">加载中…</div>;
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
      : path.startsWith("/stats")
        ? "stats"
        : path.startsWith("/attachments")
          ? "attachments"
          : path.startsWith("/views")
            ? "views"
            : "memos";
  return <Home user={phase.user} path={path} view={view} onLogout={logout} />;
}
