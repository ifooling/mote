import { useEffect, useRef, useState } from "react";
import { api } from "../api";
import { parseImportFiles, type ParsedImport } from "../../shared/import-parser";
import { toast } from "../toast";

interface Props {
  onClose: () => void;
  onImported: () => void;
}

const CHUNK_SIZE = 200;

function formatPreviewTime(ts?: number) {
  if (!ts) return "导入时间";
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function ImportDialog({ onClose, onImported }: Props) {
  const [parsed, setParsed] = useState<ParsedImport | null>(null);
  const [extraTag, setExtraTag] = useState("");
  const [dedupe, setDedupe] = useState(true);
  const [parsing, setParsing] = useState(false);
  const [importing, setImporting] = useState(false);
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [dragging, setDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !importing) onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, importing]);

  async function handleFiles(fileList: FileList | File[]) {
    const files = Array.from(fileList);
    if (!files.length) return;
    setError(null);
    setParsing(true);
    try {
      const res = await parseImportFiles(files);
      if (!res.items.length) {
        setParsed(null);
        setError("没有在文件中解析到有效笔记内容");
      } else {
        setParsed(res);
      }
    } catch (e) {
      setParsed(null);
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setParsing(false);
    }
  }

  async function startImport() {
    if (!parsed || !parsed.items.length || importing) return;
    setImporting(true);
    setError(null);
    const items = parsed.items;
    let totalImported = 0;
    let totalSkipped = 0;
    let totalInvalid = 0;

    try {
      for (let i = 0; i < items.length; i += CHUNK_SIZE) {
        const chunk = items.slice(i, i + CHUNK_SIZE);
        setProgress({ done: i, total: items.length });
        const r = await api.importMemos({
          items: chunk,
          extraTag: extraTag.trim() || undefined,
          dedupe,
        });
        totalImported += r.imported;
        totalSkipped += r.skipped;
        totalInvalid += r.invalid;
      }
      setProgress({ done: items.length, total: items.length });
      const parts = [`已导入 ${totalImported} 条笔记`];
      if (totalSkipped > 0) parts.push(`跳过重复 ${totalSkipped} 条`);
      if (totalInvalid > 0) parts.push(`忽略无效 ${totalInvalid} 条`);
      toast.success(parts.join("，"));
      onImported();
      onClose();
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (totalImported > 0) {
        // 前序批次已写入：刷新主列表并在错误提示里说明已导入条数，开启去重后可直接重试剩余批次
        onImported();
        setError(`已成功导入 ${totalImported} 条，后续批次失败：${msg}（保持「跳过重复内容」可直接重试）`);
      } else {
        setError(msg);
      }
    } finally {
      setImporting(false);
    }
  }

  return (
    <div
      className="dialog-backdrop"
      role="presentation"
      onMouseDown={() => {
        if (!importing) onClose();
      }}
    >
      <div className="dialog dialog-wide" role="dialog" aria-modal="true" onMouseDown={(e) => e.stopPropagation()}>
        <h2>导入笔记</h2>
        <p className="muted small">
          支持 <b>mote 导出（JSON / Markdown）</b>、<b>flomo 导出的 HTML</b>，或批量选择多个 <code>.md</code> 文件。
          导入后会自动保留原始创建时间并后台建立搜索索引。
        </p>

        <div
          className={"import-dropzone" + (dragging ? " dragging" : "")}
          onClick={() => !importing && inputRef.current?.click()}
          onDragOver={(e) => {
            e.preventDefault();
            if (!importing) setDragging(true);
          }}
          onDragLeave={() => setDragging(false)}
          onDrop={(e) => {
            e.preventDefault();
            setDragging(false);
            if (!importing && e.dataTransfer.files.length) void handleFiles(e.dataTransfer.files);
          }}
        >
          <input
            ref={inputRef}
            type="file"
            accept=".json,.html,.htm,.md,.markdown,.txt"
            multiple
            hidden
            onChange={(e) => {
              if (e.target.files?.length) void handleFiles(e.target.files);
              e.target.value = "";
            }}
          />
          {parsing ? (
            <span className="muted">正在解析文件…</span>
          ) : parsed ? (
            <div>
              <strong>
                已解析 {parsed.items.length} 条笔记（{parsed.formatLabel}）
              </strong>
              <div className="muted small">点击或拖拽文件可重新选择</div>
            </div>
          ) : (
            <div>
              <strong>点击选择或拖拽文件到这里</strong>
              <div className="muted small">.json · .html（flomo）· .md（支持多选）</div>
            </div>
          )}
        </div>

        {parsed?.warnings.length ? (
          <div className="muted small">{parsed.warnings.join("；")}</div>
        ) : null}

        {parsed && (
          <div className="import-preview">
            <div className="muted small">预览（前 {Math.min(3, parsed.items.length)} 条）</div>
            {parsed.items.slice(0, 3).map((item, idx) => (
              <div key={idx} className="import-preview-item">
                <span className="muted small">{formatPreviewTime(item.createdAt)}</span>
                <p>{item.content.length > 140 ? item.content.slice(0, 140) + "…" : item.content}</p>
              </div>
            ))}
          </div>
        )}

        <label>
          <span>附加标签（可选，例如 <code>导入/flomo</code>）</span>
          <input
            className="input"
            value={extraTag}
            disabled={importing}
            placeholder="留空则仅保留原笔记中的标签"
            onChange={(e) => setExtraTag(e.target.value)}
          />
        </label>

        <label className="check">
          <input type="checkbox" checked={dedupe} disabled={importing} onChange={(e) => setDedupe(e.target.checked)} />
          <span>跳过与已有笔记内容完全相同的条目（避免重复导入）</span>
        </label>

        {progress && importing && (
          <div className="muted small">
            正在导入 {progress.done} / {progress.total} …
          </div>
        )}
        {error && (
          <div className="form-error" role="alert">
            {error}
          </div>
        )}

        <div className="dialog-actions">
          <button type="button" className="btn btn-ghost" disabled={importing} onClick={onClose}>
            取消
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={!parsed || !parsed.items.length || importing}
            onClick={startImport}
          >
            {importing ? "导入中…" : parsed ? `导入 ${parsed.items.length} 条` : "开始导入"}
          </button>
        </div>
      </div>
    </div>
  );
}
