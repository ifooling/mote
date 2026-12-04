import { useEffect, useRef, useState } from "react";
import type { ListSort } from "../api";
import { setCompactMode, useCompactMode } from "../prefs";
import { IconCheck, IconCheckSquare, IconHistory, IconSliders, IconSortAsc, IconSortDesc } from "./Icons";

export const LIST_SORT_OPTIONS: { value: ListSort; label: string }[] = [
  { value: "newest", label: "最新创建" },
  { value: "oldest", label: "最早创建" },
  { value: "updated", label: "最近编辑" },
];

export const LIST_SORT_LABEL: Record<ListSort, string> = {
  newest: "最新创建",
  oldest: "最早创建",
  updated: "最近编辑",
};

export type ListSortMode = "enabled" | "search" | "disabled";

interface Props {
  /** 当前列表实际生效的排序 */
  sort: ListSort;
  /** 当前列表 / 视图的默认排序，用来标注「默认」与判断是否偏离默认 */
  defaultSort: ListSort;
  /** enabled：正常可选；search：混合检索下交由搜索条控制；disabled：回收站等固定排序列表 */
  sortMode: ListSortMode;
  onSort: (next: ListSort) => void;
  batchMode?: boolean;
  onToggleBatch?: () => void;
}

export function SortIcon({ sort, size = 15, className }: { sort: ListSort; size?: number; className?: string }) {
  if (sort === "oldest") return <IconSortAsc size={size} className={className} />;
  if (sort === "updated") return <IconHistory size={size} className={className} />;
  return <IconSortDesc size={size} className={className} />;
}

/**
 * 顶栏最右侧的「列表显示选项」弹出菜单：
 * - 始终保持 34×34 圆形按钮，不挤占搜索框；
 * - 默认排序态用静默滑块图标，偏离默认排序时切换为对应排序的语义图标并着主题色；
 * - 浮层内整合时序排序与「长笔记折叠」阅读偏好。
 */
export function ListDisplayMenu({ sort, defaultSort, sortMode, onSort, batchMode, onToggleBatch }: Props) {
  const [open, setOpen] = useState(false);
  const wrapRef = useRef<HTMLDivElement>(null);
  const compact = useCompactMode();
  const isCustomSort = sortMode === "enabled" && sort !== defaultSort;

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      if (!wrapRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  const title = isCustomSort
    ? `排序：${LIST_SORT_LABEL[sort]}（点击修改）`
    : "列表显示选项（排序与阅读偏好）";

  return (
    <div className="menu-wrap display-menu-wrap" ref={wrapRef}>
      <button
        type="button"
        className={"display-trigger" + (isCustomSort ? " active" : "") + (open ? " open" : "")}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={title}
        title={title}
        onClick={() => setOpen((v) => !v)}
      >
        {isCustomSort ? <SortIcon sort={sort} size={15} /> : <IconSliders size={15} />}
      </button>
      {open && (
        <div className="menu display-menu" role="dialog" aria-label="列表显示选项">
          {sortMode === "enabled" && (
            <>
              <div className="display-menu-label">排序方式</div>
              <div className="display-option-group" role="radiogroup" aria-label="列表排序">
                {LIST_SORT_OPTIONS.map((o) => {
                  const selected = o.value === sort;
                  return (
                    <button
                      key={o.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={"display-option" + (selected ? " on" : "")}
                      onClick={() => {
                        onSort(o.value);
                        setOpen(false);
                      }}
                    >
                      <SortIcon sort={o.value} size={14} className="display-option-icon" />
                      <span className="display-option-label">{o.label}</span>
                      {o.value === defaultSort && <span className="display-default-badge">默认</span>}
                      {selected && <IconCheck size={13} className="display-check" />}
                    </button>
                  );
                })}
              </div>
              <div className="menu-sep" />
            </>
          )}
          {sortMode === "search" && (
            <>
              <div className="display-menu-label">排序方式</div>
              <div className="display-menu-note">搜索结果由下方搜索条控制排序</div>
              <div className="menu-sep" />
            </>
          )}
          <div className="display-menu-label">显示</div>
          <div className="display-switch-row">
            <div className="display-switch-text">
              <span>长笔记折叠</span>
              {sortMode === "search" && <span className="display-switch-hint">搜索时自动展开全文</span>}
            </div>
            <button
              type="button"
              role="switch"
              aria-checked={compact}
              className={"switch" + (compact ? " on" : "")}
              aria-label="长笔记折叠"
              title="列表里把超过约 15 行的笔记折成预览"
              onClick={() => setCompactMode(!compact)}
            >
              <span className="switch-knob" />
            </button>
          </div>
          {onToggleBatch && (
            <>
              <div className="menu-sep" />
              <button
                type="button"
                className={"display-option" + (batchMode ? " on" : "")}
                onClick={() => {
                  onToggleBatch();
                  setOpen(false);
                }}
              >
                <IconCheckSquare size={14} className="display-option-icon" />
                <span className="display-option-label">{batchMode ? "退出批量管理" : "批量管理"}</span>
                {batchMode && <IconCheck size={13} className="display-check" />}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
