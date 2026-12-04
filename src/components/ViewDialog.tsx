import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { api, type Memo, type MemoFilter, type MemoViewSort } from "../api";
import { FILTER_SOURCES } from "../../shared/search-query";
import { LUCIDE_ICON_LABELS, LUCIDE_ICON_NAMES, MAX_TEXT_ICON, VIEW_ICON_PREFIX, lucideIcon } from "../../shared/view-icons";
import {
  FILTER_FIELDS,
  describeFilter,
  validateMemoFilter,
  type FilterField,
  type FilterNode,
  type FilterOp,
} from "../../shared/filter";
import { ViewIcon } from "./ViewIcon";
import { VIEW_EMOJI } from "../view-emoji";
import { VIEW_TEMPLATES, templateFilter, type ViewTemplate } from "../../shared/view-templates";

type IconPickerTab = "icons" | "emoji";

interface IconPickerPosition {
  left: number;
  width: number;
  maxHeight: number;
  top?: number;
  bottom?: number;
}

const SORTS: { key: MemoViewSort; label: string }[] = [
  { key: "newest", label: "最新创建（默认）" },
  { key: "oldest", label: "最早创建" },
  { key: "updated", label: "最近编辑" },
  { key: "relevance", label: "相关度（有搜索词时）" },
];

/* 常用 emoji 见 src/view-emoji.ts */

const OP_LABEL: Record<FilterOp, string> = {
  eq: "等于",
  neq: "不等于",
  in: "属于",
  not_in: "不属于",
  contains: "包含",
  starts_with: "开头是",
  ends_with: "结尾是",
  gt: "晚于 / 大于",
  gte: "不早于 / ≥",
  lt: "早于 / 小于",
  lte: "不晚于 / ≤",
};

interface EditCondition {
  id: string;
  kind: "condition";
  field: FilterField;
  op: FilterOp;
  value: string;
}

interface EditGroup {
  id: string;
  kind: "and" | "or";
  children: EditNode[];
}

interface EditNot {
  id: string;
  kind: "not";
  child: EditNode;
}

type EditNode = EditCondition | EditGroup | EditNot;

let seq = 0;
const nextId = () => `n${++seq}`;

function valueToString(value: unknown): string {
  if (Array.isArray(value)) return value.join(", ");
  return String(value ?? "");
}

function defaultCondition(field: FilterField = "content"): EditCondition {
  const spec = FILTER_FIELDS[field];
  const op = spec.ops[0];
  const value = spec.kind === "bool" ? "true" : spec.kind === "source" ? "wechat" : spec.kind === "visibility" ? "public" : "";
  return { id: nextId(), kind: "condition", field, op, value };
}

function defaultGroup(kind: "and" | "or" = "and", children: EditNode[] = []): EditGroup {
  return { id: nextId(), kind, children };
}

/** FilterNode → 可编辑树；编辑器根节点固定是一个 AND 组，方便添加 / 嵌套 */
function filterToEdit(filter: MemoFilter): EditGroup {
  const toEdit = (node: FilterNode): EditNode => {
    if (node.kind === "condition") {
      return { id: nextId(), kind: "condition", field: node.field, op: node.op, value: valueToString(node.value) };
    }
    if (node.kind === "not") return { id: nextId(), kind: "not", child: toEdit(node.child) };
    return { id: nextId(), kind: node.kind, children: node.children.map(toEdit) };
  };
  const root = toEdit(filter.root);
  return root.kind === "and" ? root : defaultGroup("and", [root]);
}

/** 可编辑树 → FilterNode；空条件 / 空分组返回 null */
function editToNode(node: EditNode): FilterNode | null {
  if (node.kind === "condition") {
    const spec = FILTER_FIELDS[node.field];
    const op = spec.ops.includes(node.op) ? node.op : spec.ops[0];
    if (spec.kind === "bool") {
      return { kind: "condition", field: node.field, op: "eq", value: node.value !== "false" };
    }
    if (spec.kind === "date" || spec.kind === "text" || spec.kind === "tag") {
      const value = node.value.trim();
      return value ? { kind: "condition", field: node.field, op, value } : null;
    }
    if (op === "in" || op === "not_in") {
      const values = node.value.split(/[\s,]+/).filter(Boolean);
      return values.length ? { kind: "condition", field: node.field, op, value: values } : null;
    }
    const value = node.value.trim();
    return value ? { kind: "condition", field: node.field, op, value } : null;
  }
  if (node.kind === "not") {
    const child = editToNode(node.child);
    return child ? { kind: "not", child } : null;
  }
  const children = node.children
    .map(editToNode)
    .filter((child): child is FilterNode => child !== null);
  if (!children.length) return null;
  if (children.length === 1) return children[0];
  return { kind: node.kind, children };
}

function editToFilter(root: EditGroup): MemoFilter {
  const node = editToNode(root);
  if (!node) return { version: 1, root: { kind: "and", children: [] } };
  return { version: 1, root: node };
}

function isMultiValue(field: FilterField, op: FilterOp): boolean {
  if (field !== "source" && field !== "visibility") return false;
  return op === "in" || op === "not_in";
}

interface Props {
  mode: "create" | "rename";
  initialName?: string;
  initialSort?: MemoViewSort;
  initialIcon?: string | null;
  initialFilter: MemoFilter;
  onClose: () => void;
  onSubmit: (name: string, sort: MemoViewSort, filter: MemoFilter, icon: string | null) => Promise<void>;
}

/** 视图编辑器：可嵌套的条件树（AND / OR / NOT）+ 高级 JSON，支持服务端验证与预览 */
export function ViewDialog({ mode, initialName = "", initialSort = "newest", initialIcon = null, initialFilter, onClose, onSubmit }: Props) {
  const [name, setName] = useState(initialName);
  const [icon, setIcon] = useState(initialIcon ?? "");
  const [sort, setSort] = useState<MemoViewSort>(initialSort);
  const [root, setRoot] = useState<EditGroup>(() => filterToEdit(initialFilter));
  const [advanced, setAdvanced] = useState(false);
  const [json, setJson] = useState(() => JSON.stringify(initialFilter, null, 2));
  const [busy, setBusy] = useState<"validate" | "preview" | "save" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [count, setCount] = useState<number | null>(null);
  const [preview, setPreview] = useState<Memo[] | null>(null);
  const [pendingTemplate, setPendingTemplate] = useState<ViewTemplate | null>(null);
  const [iconPickerOpen, setIconPickerOpen] = useState(false);
  const [iconPickerTab, setIconPickerTab] = useState<IconPickerTab>("icons");
  const [iconPickerQuery, setIconPickerQuery] = useState("");
  const [iconPickerPos, setIconPickerPos] = useState<IconPickerPosition | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const iconTriggerRef = useRef<HTMLButtonElement>(null);
  const iconPopoverRef = useRef<HTMLDivElement>(null);
  const iconSearchRef = useRef<HTMLInputElement>(null);
  const iconOpenRef = useRef(false);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  iconOpenRef.current = iconPickerOpen;
  const previewFilter = useMemo(() => editToFilter(root), [root]);

  const iconPickerSearch = iconPickerQuery.trim();
  const iconPickerNeedle = iconPickerSearch.toLowerCase();
  const iconChoices = LUCIDE_ICON_NAMES.filter((item) => {
    if (!iconPickerSearch) return true;
    return item.includes(iconPickerNeedle) || LUCIDE_ICON_LABELS[item].includes(iconPickerSearch);
  });
  const emojiChoices = VIEW_EMOJI.filter((item) => {
    if (!iconPickerSearch) return true;
    return item.char.includes(iconPickerSearch) || item.label.toLowerCase().includes(iconPickerNeedle);
  });
  const customTextIcon =
    iconPickerTab === "emoji" &&
    iconPickerSearch.length > 0 &&
    iconPickerSearch.length <= MAX_TEXT_ICON &&
    !VIEW_EMOJI.some((item) => item.char === iconPickerSearch)
      ? iconPickerSearch
      : "";
  const hasGridChoices = iconPickerTab === "icons" ? iconChoices.length > 0 : emojiChoices.length > 0;

  useEffect(() => {
    inputRef.current?.focus();
    inputRef.current?.select();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (iconOpenRef.current) {
        setIconPickerOpen(false);
        setIconPickerQuery("");
        iconTriggerRef.current?.focus();
        return;
      }
      closeRef.current();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  // 弹层打开时聚焦搜索框；切 tab 也重新聚焦
  useEffect(() => {
    if (iconPickerOpen) iconSearchRef.current?.focus();
  }, [iconPickerOpen, iconPickerTab]);

  // 点击弹层和触发器之外关闭；窗口尺寸变化时直接收起，避免 fixed 定位漂浮
  useEffect(() => {
    if (!iconPickerOpen) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (iconPopoverRef.current?.contains(target) || iconTriggerRef.current?.contains(target)) return;
      setIconPickerOpen(false);
      setIconPickerQuery("");
    };
    const onResize = () => setIconPickerOpen(false);
    const onScroll = (e: Event) => {
      // 弹层内部网格自己滚动时不关闭，只处理对话框 / 页面滚动导致锚点漂移
      if (iconPopoverRef.current?.contains(e.target as Node)) return;
      setIconPickerOpen(false);
    };
    document.addEventListener("mousedown", onDown, true);
    window.addEventListener("resize", onResize);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("resize", onResize);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [iconPickerOpen]);

  function selectViewIcon(value: string) {
    setIcon(value);
    setIconPickerOpen(false);
    setIconPickerQuery("");
    iconTriggerRef.current?.focus();
  }

  function toggleIconPicker() {
    if (iconPickerOpen) {
      setIconPickerOpen(false);
      setIconPickerQuery("");
      return;
    }
    const rect = iconTriggerRef.current?.getBoundingClientRect();
    if (!rect) return;
    const width = Math.min(306, window.innerWidth - 24);
    const left = Math.max(12, Math.min(rect.left, window.innerWidth - width - 12));
    const spaceBelow = window.innerHeight - rect.bottom - 18;
    const spaceAbove = rect.top - 18;
    const openAbove = spaceBelow < 300 && spaceAbove > spaceBelow;
    const maxHeight = Math.max(180, Math.min(360, openAbove ? spaceAbove : spaceBelow));
    setIconPickerPos({
      left,
      width,
      maxHeight,
      ...(openAbove ? { bottom: window.innerHeight - rect.top + 6 } : { top: rect.bottom + 6 }),
    });
    setIconPickerTab(icon && !icon.startsWith(VIEW_ICON_PREFIX) ? "emoji" : "icons");
    setIconPickerQuery("");
    setIconPickerOpen(true);
  }

  function currentFilter(): MemoFilter {
    if (advanced) return validateMemoFilter(JSON.parse(json));
    return previewFilter;
  }

  function resetFeedback() {
    setCount(null);
    setPreview(null);
    setError(null);
  }

  /** 应用模板：空树直接替换；已有条件时先让用户选替换 / 追加 */
  function applyTemplate(tpl: ViewTemplate, mode: "replace" | "append") {
    const next = filterToEdit(templateFilter(tpl));
    if (mode === "replace") setRoot(next);
    else setRoot(defaultGroup("and", [root, next]));
    setName((cur) => (cur.trim() ? cur : tpl.title));
    setIcon((cur) => (cur.trim() ? cur : tpl.icon));
    setPendingTemplate(null);
    resetFeedback();
  }

  function chooseTemplate(tpl: ViewTemplate) {
    if (!editToNode(root)) applyTemplate(tpl, "replace");
    else setPendingTemplate(tpl);
  }

  function toggleAdvanced(next: boolean) {
    if (next) {
      try {
        setJson(JSON.stringify(currentFilter(), null, 2));
        setAdvanced(true);
        setError(null);
      } catch (e) {
        setError(e instanceof Error ? e.message : String(e));
      }
      return;
    }
    try {
      const filter = validateMemoFilter(JSON.parse(json));
      setRoot(filterToEdit(filter));
      setAdvanced(false);
      resetFeedback();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  async function runValidate() {
    if (busy) return;
    setBusy("validate");
    setError(null);
    try {
      const r = await api.validateView(currentFilter());
      setCount(r.count);
      setPreview(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function runPreview() {
    if (busy) return;
    setBusy("preview");
    setError(null);
    try {
      const r = await api.previewView(currentFilter());
      setCount(r.count);
      setPreview(r.memos);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(null);
    }
  }

  async function submit() {
    if (busy) return;
    const trimmed = name.trim();
    if (!trimmed) {
      setError("给视图起个名字");
      inputRef.current?.focus();
      return;
    }
    setBusy("save");
    setError(null);
    try {
      await onSubmit(trimmed, sort, currentFilter(), icon.trim() || null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(null);
    }
  }

  const hint = (() => {
    try {
      return describeFilter(currentFilter());
    } catch {
      return [];
    }
  })();

  function renderNode(node: EditNode, depth: number, onChange: (next: EditNode) => void, onRemove?: () => void): ReactNode {
    if (node.kind === "condition") {
      const spec = FILTER_FIELDS[node.field];
      const multi = isMultiValue(node.field, node.op);
      const enumValues: readonly string[] | null =
        node.field === "source" ? FILTER_SOURCES : node.field === "visibility" ? ["public", "private"] : null;
      return (
        <div className="view-editor-row" style={depth ? { marginLeft: depth * 12 } : undefined}>
          <select
            value={node.field}
            onChange={(e) => {
              const field = e.target.value as FilterField;
              const next = defaultCondition(field);
              onChange({ ...next, id: node.id });
            }}
            aria-label="字段"
          >
            {Object.entries(FILTER_FIELDS).map(([field, meta]) => (
              <option key={field} value={field}>
                {meta.label}
              </option>
            ))}
          </select>
          <select value={node.op} onChange={(e) => onChange({ ...node, op: e.target.value as FilterOp })} aria-label="操作符">
            {spec.ops.map((op) => (
              <option key={op} value={op}>
                {OP_LABEL[op]}
              </option>
            ))}
          </select>
          {spec.kind === "bool" ? (
            <select value={node.value} onChange={(e) => onChange({ ...node, value: e.target.value })} aria-label="值">
              <option value="true">是</option>
              <option value="false">否</option>
            </select>
          ) : enumValues && !multi ? (
            <select value={node.value} onChange={(e) => onChange({ ...node, value: e.target.value })} aria-label="值">
              {enumValues.map((value) => (
                <option key={value} value={value}>
                  {value}
                </option>
              ))}
            </select>
          ) : (
            <input
              value={node.value}
              onChange={(e) => onChange({ ...node, value: e.target.value })}
              placeholder={
                multi
                  ? "用逗号分隔，例如 wechat, cli"
                  : spec.kind === "date"
                    ? "YYYY-MM-DD / today / 7d"
                    : spec.kind === "tag"
                      ? "标签，如 project/mote"
                      : "值"
              }
              aria-label="值"
            />
          )}
          {onRemove && (
            <button type="button" className="icon-btn view-node-remove" onClick={onRemove} aria-label="删除条件" title="删除条件">
              ×
            </button>
          )}
          {!onRemove && <span />}
        </div>
      );
    }

    if (node.kind === "not") {
      return (
        <div className="view-node view-node-not">
          <div className="view-node-head">
            <span className="view-node-label">非（NOT）</span>
            {onRemove && (
              <button type="button" className="icon-btn view-node-remove" onClick={onRemove} aria-label="删除 NOT" title="删除">
                ×
              </button>
            )}
          </div>
          {renderNode(node.child, depth + 1, (next) => onChange({ ...node, child: next }))}
        </div>
      );
    }

    const addChild = (child: EditNode) => {
      onChange({ ...node, children: [...node.children, child] });
      resetFeedback();
    };
    return (
      <div className="view-node">
        <div className="view-node-head">
          <div className="segmented segmented-sm view-node-logic">
            <button
              type="button"
              className={node.kind === "and" ? "on" : ""}
              onClick={() => onChange({ ...node, kind: "and" })}
            >
              全部满足
            </button>
            <button
              type="button"
              className={node.kind === "or" ? "on" : ""}
              onClick={() => onChange({ ...node, kind: "or" })}
            >
              任一满足
            </button>
          </div>
          {onRemove && (
            <button type="button" className="icon-btn view-node-remove" onClick={onRemove} aria-label="删除分组" title="删除分组">
              ×
            </button>
          )}
        </div>
        {node.children.length === 0 && <div className="muted small view-node-empty">空分组 = 不筛选</div>}
        <div className="view-node-children">
          {node.children.map((child, index) => (
            <div key={child.id}>
              {renderNode(
                child,
                depth + 1,
                (next) => onChange({ ...node, children: node.children.map((c, i) => (i === index ? next : c)) }),
                () => {
                  onChange({ ...node, children: node.children.filter((_, i) => i !== index) });
                  resetFeedback();
                },
              )}
            </div>
          ))}
        </div>
        <div className="view-node-add">
          <button type="button" className="link-btn" onClick={() => addChild(defaultCondition())}>
            + 条件
          </button>
          <button type="button" className="link-btn" onClick={() => addChild(defaultGroup("and", [defaultCondition()]))}>
            + 分组
          </button>
          <button
            type="button"
            className="link-btn"
            onClick={() => addChild({ id: nextId(), kind: "not", child: defaultGroup("and", [defaultCondition()]) })}
          >
            + 非
          </button>
        </div>
      </div>
    );
  }

  return createPortal(
    <div className="dialog-backdrop" role="presentation" onMouseDown={onClose}>
      <form
        className="dialog dialog-wide view-editor-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="view-dialog-title"
        onMouseDown={(e) => e.stopPropagation()}
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        <div className="view-editor-head">
          <div>
            <h2 id="view-dialog-title">{mode === "create" ? "新建视图" : "编辑视图"}</h2>
            <p className="muted small">视图是一组命名过滤器，可以和搜索、标签同时叠加。</p>
          </div>
          <button type="button" className="btn btn-ghost btn-sm" onClick={onClose} disabled={busy !== null}>
            取消
          </button>
        </div>

        <div className="view-editor-body">
          <div className="view-editor-main">
        <div className="view-editor-meta">
          <div className="view-editor-field">
            名称
            <span className="view-editor-name-row">
              <button
                ref={iconTriggerRef}
                type="button"
                className="view-icon-trigger"
                onClick={toggleIconPicker}
                aria-haspopup="dialog"
                aria-expanded={iconPickerOpen}
                aria-label="选择视图图标"
                title="选择视图图标"
              >
                <ViewIcon icon={icon} size={17} />
              </button>
              <input
                ref={inputRef}
                value={name}
                maxLength={60}
                onChange={(e) => setName(e.target.value)}
                placeholder="例如：待办、微信收藏、本月长文"
                aria-label="名称"
              />
            </span>
          </div>
          <label>
            默认排序
            <select value={sort} onChange={(e) => setSort(e.target.value as MemoViewSort)}>
              {SORTS.map((s) => (
                <option key={s.key} value={s.key}>
                  {s.label}
                </option>
              ))}
            </select>
          </label>
        </div>

        <div className="view-editor-filter">
          <div className="view-editor-filter-head">
            <span className="field-label">筛选条件</span>
            <button type="button" className="link-btn" onClick={() => toggleAdvanced(!advanced)}>
              {advanced ? "条件编辑器" : "高级 JSON"}
            </button>
          </div>

          {advanced ? (
            <>
              <textarea
                className="view-json"
                rows={12}
                spellCheck={false}
                value={json}
                onChange={(e) => {
                  setJson(e.target.value);
                  setCount(null);
                  setPreview(null);
                }}
                aria-label="筛选 AST JSON"
              />
              <div className="muted small">
                直接编辑版本化 filter AST；保存前服务端会校验字段、操作符和嵌套深度。
              </div>
            </>
          ) : (
            renderNode(root, 0, (next) => {
              if (next.kind === "and" || next.kind === "or") setRoot(next);
              else setRoot(defaultGroup("and", [next]));
              resetFeedback();
            })
          )}

          {!advanced && hint.length > 0 && (
            <div className="view-editor-hint muted small">
              {hint.map((item, index) => (
                <span key={`${index}-${item}`}>{item}</span>
              ))}
            </div>
          )}
        </div>
          </div>

          <aside className="view-template-panel" aria-label="视图模板">
            <div className="view-template-head">
              <span className="field-label">模板</span>
              <span className="muted small">点一下填入条件</span>
            </div>

            {pendingTemplate && (
              <div className="view-template-pending">
                <div className="view-template-pending-title">应用「{pendingTemplate.title}」</div>
                <div className="view-template-pending-actions">
                  <button type="button" className="btn btn-primary btn-sm" onClick={() => applyTemplate(pendingTemplate, "replace")}>
                    替换
                  </button>
                  <button type="button" className="btn btn-ghost btn-sm" onClick={() => applyTemplate(pendingTemplate, "append")}>
                    追加
                  </button>
                  <button type="button" className="link-btn" onClick={() => setPendingTemplate(null)}>
                    取消
                  </button>
                </div>
              </div>
            )}

            <div className="view-template-list">
              {VIEW_TEMPLATES.map((tpl) => (
                <button key={tpl.id} type="button" className="view-template" onClick={() => chooseTemplate(tpl)}>
                  <span className="view-template-icon"><ViewIcon icon={tpl.icon} size={14} /></span>
                  <span className="view-template-text">
                    <span className="view-template-title">{tpl.title}</span>
                    <span className="view-template-desc">{tpl.description}</span>
                  </span>
                </button>
              ))}
            </div>
          </aside>
        </div>

        {error && <div className="form-error">{error}</div>}
        {count !== null && (
          <div className="view-editor-feedback">
            <span className="lens-chip">匹配 {count} 条</span>
            {preview && preview.length > 0 && (
              <ul className="view-editor-preview">
                {preview.map((memo) => (
                  <li key={memo.id}>
                    <span className="muted small">{new Date(memo.createdAt).toLocaleDateString()}</span>
                    {memo.content.slice(0, 90) || "（无正文）"}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        <div className="dialog-actions">
          <button type="button" className="btn btn-ghost" onClick={runValidate} disabled={busy !== null}>
            {busy === "validate" ? "验证中…" : "验证"}
          </button>
          <button type="button" className="btn btn-ghost" onClick={runPreview} disabled={busy !== null}>
            {busy === "preview" ? "预览中…" : "预览"}
          </button>
          <span className="spacer" />
          <button type="submit" className="btn btn-primary" disabled={busy !== null || !name.trim()}>
            {busy === "save" ? "保存中…" : "保存"}
          </button>
        </div>

        {/* 图标弹层：fixed 定位并挂到 body，避免被对话框的滚动容器裁掉 */}
        {iconPickerOpen && iconPickerPos &&
          createPortal(
            <div
              ref={iconPopoverRef}
              className="view-icon-popover"
              role="dialog"
              aria-label="选择视图图标"
              style={{
                left: iconPickerPos.left,
                width: iconPickerPos.width,
                maxHeight: iconPickerPos.maxHeight,
                top: iconPickerPos.top,
                bottom: iconPickerPos.bottom,
              }}
            >
              <div className="view-icon-popover-head">
                <div className="view-icon-tabs" role="tablist" aria-label="图标类型">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={iconPickerTab === "icons"}
                    className={iconPickerTab === "icons" ? "on" : ""}
                    onClick={() => {
                      setIconPickerTab("icons");
                      setIconPickerQuery("");
                    }}
                  >
                    图标
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={iconPickerTab === "emoji"}
                    className={iconPickerTab === "emoji" ? "on" : ""}
                    onClick={() => {
                      setIconPickerTab("emoji");
                      setIconPickerQuery("");
                    }}
                  >
                    表情
                  </button>
                </div>
                <button
                  type="button"
                  className="link-btn view-icon-reset"
                  disabled={!icon}
                  onClick={() => selectViewIcon("")}
                >
                  使用默认图标
                </button>
              </div>

              <input
                ref={iconSearchRef}
                className="view-icon-search"
                value={iconPickerQuery}
                onChange={(e) => setIconPickerQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key !== "Enter" || e.nativeEvent.isComposing || !iconPickerSearch) return;
                  e.preventDefault();
                  if (iconPickerTab === "icons") {
                    const first = iconChoices[0];
                    if (first) selectViewIcon(lucideIcon(first));
                  } else {
                    const value = emojiChoices[0]?.char ?? customTextIcon;
                    if (value) selectViewIcon(value);
                  }
                }}
                placeholder={iconPickerTab === "icons" ? "搜索图标（支持中文 / 英文）…" : "搜索或粘贴表情…"}
                aria-label={iconPickerTab === "icons" ? "搜索图标" : "搜索或粘贴表情"}
              />

              {customTextIcon && (
                <button type="button" className="view-icon-custom" onClick={() => selectViewIcon(customTextIcon)}>
                  使用「{customTextIcon}」
                </button>
              )}

              {hasGridChoices ? (
                <div className="view-icon-grid" role="group" aria-label={iconPickerTab === "icons" ? "内置图标" : "表情"}>
                  {iconPickerTab === "icons"
                    ? iconChoices.map((item) => {
                        const value = lucideIcon(item);
                        return (
                          <button
                            key={item}
                            type="button"
                            className={"view-icon-cell" + (icon === value ? " on" : "")}
                            onClick={() => selectViewIcon(value)}
                            aria-pressed={icon === value}
                            title={LUCIDE_ICON_LABELS[item]}
                            aria-label={LUCIDE_ICON_LABELS[item]}
                          >
                            <ViewIcon icon={value} size={17} />
                          </button>
                        );
                      })
                    : emojiChoices.map((item) => (
                        <button
                          key={item.char}
                          type="button"
                          className={"view-icon-cell" + (icon === item.char ? " on" : "")}
                          onClick={() => selectViewIcon(item.char)}
                          aria-pressed={icon === item.char}
                          title={item.label}
                          aria-label={item.label}
                        >
                          {item.char}
                        </button>
                      ))}
                </div>
              ) : (
                !customTextIcon && <p className="view-icon-empty muted small">没有匹配的{iconPickerTab === "icons" ? "图标" : "表情"}</p>
              )}

              <p className="view-icon-hint muted small">
                {iconPickerTab === "icons" ? "选择内置图标；名称支持中英文搜索。" : "选择常用表情，或粘贴一个表情后按 Enter。"}
              </p>
            </div>,
            document.body,
          )}
      </form>
    </div>,
    document.body,
  );
}
