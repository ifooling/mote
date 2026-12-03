import { useEffect, useState } from "react";
import { api, type MemoFilter, type MemoView, type MemoViewSort } from "../api";
import { describeFilter } from "../../shared/filter";
import { navigate } from "../router";
import { confirmDialog } from "./ConfirmDialog";
import { ViewDialog } from "./ViewDialog";
import { VIEW_TEMPLATES, type ViewTemplate } from "../../shared/view-templates";
import { IconDiamond, IconMenu, IconPlus } from "./Icons";
import { ViewIcon } from "./ViewIcon";

const SORT_LABEL: Record<MemoViewSort, string> = {
  newest: "最新创建",
  oldest: "最早创建",
  updated: "最近编辑",
  relevance: "相关度",
};

type DialogState =
  | { mode: "create"; template?: ViewTemplate }
  | { mode: "edit"; view: MemoView };

/** 点击视图：回到时间线并带上 #view=；标签 / 搜索保留在 hash 里 */
function openTimeline(viewId: string) {
  const params = new URLSearchParams(location.hash.replace(/^#/, ""));
  params.delete("state");
  params.set("view", viewId);
  navigate(`/#${params.toString()}`);
}

interface Props {
  onMenu: () => void;
  /** 视图增删改后刷新父组件的侧栏数据 */
  onChanged: () => void;
}

export function ViewsPage({ onMenu, onChanged }: Props) {
  const [views, setViews] = useState<MemoView[] | null>(null);
  const [dialog, setDialog] = useState<DialogState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    try {
      const r = await api.views();
      setViews(r.views);
      setError(null);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      // 加载失败也要结束“加载中”，把错误露出来
      setViews((prev) => prev ?? []);
    }
  }

  useEffect(() => {
    load();
  }, []);

  async function createView(name: string, sort: MemoViewSort, filter: MemoFilter, icon: string | null) {
    if (!dialog || dialog.mode !== "create") return;
    await api.createView({ name, filter, sort, icon });
    setDialog(null);
    await load();
    onChanged();
  }

  async function updateView(name: string, sort: MemoViewSort, filter: MemoFilter, icon: string | null) {
    if (!dialog || dialog.mode !== "edit") return;
    await api.updateView(dialog.view.id, { name, sort, filter, icon });
    setDialog(null);
    await load();
    onChanged();
  }

  async function removeView(view: MemoView) {
    const ok = await confirmDialog({
      title: `删除视图「${view.name}」？`,
      message: "只删除这个筛选视图，视图里的笔记不会受影响。",
      confirmLabel: "删除视图",
      danger: true,
    });
    if (!ok || busy) return;
    setBusy(true);
    try {
      await api.deleteView(view.id);
      await load();
      onChanged();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  }

  /** 内置视图不参与排序：只在用户视图之间移动，并保留内置视图在列表最前 */
  async function moveView(viewId: string, dir: -1 | 1) {
    if (!views || busy) return;
    const userViews = views.filter((v) => !v.builtin);
    const index = userViews.findIndex((v) => v.id === viewId);
    const target = index + dir;
    if (index < 0 || target < 0 || target >= userViews.length) return;
    const ids = userViews.map((v) => v.id);
    [ids[index], ids[target]] = [ids[target], ids[index]];
    const reordered = ids
      .map((id) => userViews.find((v) => v.id === id))
      .filter((v): v is MemoView => Boolean(v));
    setBusy(true);
    // 先本地换序，失败再以服务端为准
    setViews([...views.filter((v) => v.builtin), ...reordered]);
    try {
      const r = await api.reorderViews(ids);
      setViews(r.views);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      await load();
    } finally {
      setBusy(false);
    }
  }

  const userViews = views?.filter((v) => !v.builtin) ?? [];

  return (
    <>
      <div className="topbar">
        <button className="icon-btn menu-toggle" onClick={onMenu} aria-label="菜单">
          <IconMenu size={17} />
        </button>
        <div className="title">视图</div>
        <button type="button" className="btn btn-primary btn-sm" onClick={() => setDialog({ mode: "create" })}>
          <IconPlus size={13} /> 新建视图
        </button>
      </div>

      <p className="muted small views-intro">
        视图是一组命名过滤器：把常用条件存下来，在侧栏一键切换。视图可以和搜索、标签同时叠加，不会互相清空。
      </p>

      <div className="views-templates">
        <span className="field-label">从模板开始</span>
        <div className="views-template-chips">
          {VIEW_TEMPLATES.map((tpl) => (
            <button
              key={tpl.id}
              type="button"
              className="view-template-chip"
              onClick={() => setDialog({ mode: "create", template: tpl })}
              title={tpl.description}
            >
              <ViewIcon icon={tpl.icon} size={13} />
              {tpl.title}
            </button>
          ))}
        </div>
      </div>

      {error && <div className="form-error">{error}</div>}

      {views === null ? (
        <div className="empty muted small">加载中…</div>
      ) : (
        <div className="views-grid">
          {userViews.length === 0 && (
            <div className="placeholder-card views-empty">
              <div className="placeholder-icon">
                <IconDiamond size={20} />
              </div>
              <h3>还没有保存的视图</h3>
              <p className="muted">
                在时间线里筛好标签或搜索条件后点「存为视图」，也可以直接在这里新建。
              </p>
              <button type="button" className="btn btn-primary btn-sm" onClick={() => setDialog({ mode: "create" })}>
                新建视图
              </button>
            </div>
          )}

          {views.map((view) => {
            const chips = describeFilter(view.filter);
            const firstUser = userViews[0]?.id === view.id;
            const lastUser = userViews[userViews.length - 1]?.id === view.id;
            return (
              <article key={view.id} className={"view-card" + (view.builtin ? " builtin" : "")}>
                <button type="button" className="view-card-main" onClick={() => openTimeline(view.id)}>
                  <span className="view-card-icon" aria-hidden>
                    <ViewIcon icon={view.icon} size={16} />
                  </span>
                  <span className="view-card-text">
                    <span className="view-card-name">
                      {view.name}
                      {view.builtin && <span className="builtin-badge">内置</span>}
                    </span>
                    <span className="view-card-meta muted small">
                      {view.count} 条 · 默认 {SORT_LABEL[view.sort]}
                    </span>
                  </span>
                </button>
                <div className="view-card-chips">
                  {chips.length === 0 ? (
                    <span className="muted small">全部笔记</span>
                  ) : (
                    chips.map((chip, i) => (
                      <span key={`${i}-${chip}`} className="lens-chip">
                        {chip}
                      </span>
                    ))
                  )}
                </div>
                <div className="view-card-actions">
                  {view.builtin ? (
                    <button type="button" className="btn btn-ghost btn-sm" onClick={() => openTimeline(view.id)}>
                      打开
                    </button>
                  ) : (
                    <>
                      <button type="button" className="btn btn-ghost btn-sm" onClick={() => setDialog({ mode: "edit", view })}>
                        编辑
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => moveView(view.id, -1)}
                        disabled={firstUser || busy}
                        aria-label="上移"
                        title="上移"
                      >
                        ↑
                      </button>
                      <button
                        type="button"
                        className="icon-btn"
                        onClick={() => moveView(view.id, 1)}
                        disabled={lastUser || busy}
                        aria-label="下移"
                        title="下移"
                      >
                        ↓
                      </button>
                      <button type="button" className="btn btn-ghost btn-sm danger-text" onClick={() => removeView(view)}>
                        删除
                      </button>
                    </>
                  )}
                </div>
              </article>
            );
          })}

        </div>
      )}

      <p className="muted small views-hint">
        高级玩法：在编辑器里切到「高级 JSON」直接编辑筛选 AST，节点形如{" "}
        <code>{'{ "kind": "and", "children": [...] }'}</code>，支持 <code>and</code> / <code>or</code> / <code>not</code> 嵌套。
      </p>

      {dialog && (
        <ViewDialog
          mode={dialog.mode === "create" ? "create" : "rename"}
          initialName={dialog.mode === "edit" ? dialog.view.name : (dialog.template?.title ?? "")}
          initialSort={dialog.mode === "edit" ? dialog.view.sort : "newest"}
          initialIcon={dialog.mode === "edit" ? dialog.view.icon : (dialog.template?.icon ?? null)}
          initialFilter={
            dialog.mode === "edit"
              ? dialog.view.filter
              : (dialog.template?.filter ?? { version: 1, root: { kind: "and", children: [] } })
          }
          onClose={() => setDialog(null)}
          onSubmit={dialog.mode === "create" ? createView : updateView}
        />
      )}
    </>
  );
}
