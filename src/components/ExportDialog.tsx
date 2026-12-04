import { useEffect, useState } from "react";
import { api, type MemoView, type TagCount } from "../api";

interface Props {
  tags: TagCount[];
  views: MemoView[];
  defaultTag: string | null;
  defaultView?: string | null;
  onClose: () => void;
}

export function ExportDialog({ tags, views, defaultTag, defaultView, onClose }: Props) {
  const [tag, setTag] = useState(defaultTag ?? "");
  const [view, setView] = useState(defaultView ?? "");
  const [format, setFormat] = useState<"md" | "json">("md");
  const [raw, setRaw] = useState(false);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  // 父级标签也可单独导出（会包含所有子标签）
  const allPaths = [...new Set(tags.flatMap(({ tag }) => tag.split("/").map((_, i, a) => a.slice(0, i + 1).join("/"))))].sort();

  return (
    <div className="dialog-backdrop" role="presentation" onMouseDown={onClose}>
      <div className="dialog" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <h2>导出笔记</h2>
        <p className="muted small">导出为 Markdown 或 JSON，方便交给 AI 分析。选择父标签时会包含其全部子标签。</p>
        <label>
          <span>视图</span>
          <select value={view} onChange={(e) => setView(e.target.value)}>
            <option value="">不按视图筛选</option>
            {views.map((v) => (
              <option key={v.id} value={v.id}>
                {v.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <span>标签</span>
          <select value={tag} onChange={(e) => setTag(e.target.value)}>
            <option value="">全部笔记</option>
            {allPaths.map((p) => (
              <option key={p} value={p}>
                #{p}
              </option>
            ))}
          </select>
        </label>
        <div className="segmented">
          <button className={format === "md" ? "on" : ""} onClick={() => setFormat("md")}>Markdown</button>
          <button className={format === "json" ? "on" : ""} onClick={() => setFormat("json")}>JSON</button>
        </div>
        <label className="check">
          <input type="checkbox" checked={raw} onChange={(e) => setRaw(e.target.checked)} />
          <span>包含隐私原文</span>
        </label>
        <div className="dialog-actions">
          <button className="btn btn-ghost" onClick={onClose}>取消</button>
          <a className="btn btn-primary" href={api.exportUrl({ tag: tag || undefined, view: view || undefined, format, private: raw ? "raw" : undefined })} onClick={onClose}>
            下载
          </a>
        </div>
      </div>
    </div>
  );
}
