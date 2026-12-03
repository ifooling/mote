import { useState } from "react";
import { api } from "../api";
import { silkToWavUrl } from "../silk";

/** 语音时长：不足一分钟用 12″，超过用 1′05″ */
export function formatDuration(ms: number | null) {
  if (!ms) return "";
  const s = Math.round(ms / 1000);
  return s >= 60 ? `${Math.floor(s / 60)}′${String(s % 60).padStart(2, "0")}″` : `${s}″`;
}

/**
 * 点击后才下载并解码 SILK，解码完成后用原生播放器播放。
 * memo 卡片和附件库共用；附件库里需要外层控制跳转，所以只把播放按钮放在这里。
 */
export function VoicePlayer({ id, durationMs }: { id: string; durationMs: number | null }) {
  const [src, setSrc] = useState<string | null>(null);
  const [state, setState] = useState<"idle" | "loading" | "error">("idle");
  if (src) return <audio controls autoPlay src={src} />;
  const label = formatDuration(durationMs);
  return (
    <button
      className="att-voice-play"
      disabled={state === "loading"}
      aria-label={`播放语音${label ? "，" + label : ""}`}
      onClick={async () => {
        setState("loading");
        try {
          setSrc(await silkToWavUrl(api.attachmentUrl(id)));
        } catch (e) {
          console.error(e);
          setState("error");
        }
      }}
    >
      <span className="att-voice-dot" aria-hidden="true">
        <svg width="9" height="9" viewBox="0 0 10 10">
          <path d="M2.5 1.5l6 3.5-6 3.5z" fill="currentColor" />
        </svg>
      </span>
      <span className="att-voice-wave" aria-hidden="true" />
      <span className="att-voice-time">
        {state === "error" ? "解码失败" : state === "loading" ? "加载中" : label || "播放"}
      </span>
    </button>
  );
}
