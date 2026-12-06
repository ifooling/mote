import { useEffect, useLayoutEffect, useState, type RefObject } from "react";

/** 内容高度超过该阈值（约 15 行）才触发折叠，与 360px 折叠高度间留出 80px 缓冲，避免只多一两行也折叠 */
const COLLAPSE_TRIGGER_PX = 440;

/**
 * 本次会话里被手动展开的 memo。翻页、切筛选、切视图导致卡片重新挂载时仍保持展开，
 * 刷新页面则回到默认收起，避免"某几条永远是展开的"这种说不清的状态。
 */
const expandedIds = new Set<string>();

/** 模块级共享单一 ResizeObserver，避免长列表上百张卡片各自 new ResizeObserver 的线性开销 */
const resizeListeners = new WeakMap<Element, () => void>();
let sharedResizeObserver: ResizeObserver | null = null;

function observeResize(el: Element, cb: () => void): () => void {
  if (typeof ResizeObserver === "undefined") return () => {};
  if (!sharedResizeObserver) {
    sharedResizeObserver = new ResizeObserver((entries) => {
      for (const entry of entries) {
        resizeListeners.get(entry.target)?.();
      }
    });
  }
  resizeListeners.set(el, cb);
  sharedResizeObserver.observe(el);
  return () => {
    resizeListeners.delete(el);
    sharedResizeObserver?.unobserve(el);
  };
}

/**
 * 监听长笔记正文容器的自然高度（.markdown 位于 .markdown-wrap 内，不会被 max-height 限制），
 * 自动响应字体加载、图片撑开、Mermaid 图表渲染与窗口缩放。
 */
export function useCollapsible(
  contentRef: RefObject<HTMLElement | null>,
  cardRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  keyDep: unknown,
  /** 用于记住展开态的 memo id；不传则展开态只活在本组件里 */
  rememberKey?: string,
) {
  const [overflows, setOverflows] = useState(false);
  const [expanded, setExpanded] = useState(() => (rememberKey ? expandedIds.has(rememberKey) : false));

  // 同一个组件实例被复用去渲染另一条 memo 时，按那一条自己的记忆恢复
  useEffect(() => {
    setExpanded(rememberKey ? expandedIds.has(rememberKey) : false);
  }, [rememberKey]);

  useLayoutEffect(() => {
    const el = contentRef.current;
    if (!enabled || !el) {
      setOverflows(false);
      return;
    }
    const measure = () => {
      const h = Math.max(el.offsetHeight, el.scrollHeight);
      setOverflows(h > COLLAPSE_TRIGGER_PX);
    };
    measure();
    return observeResize(el, measure);
  }, [contentRef, enabled, keyDep]);

  function toggle() {
    const next = !expanded;
    setExpanded(next);
    if (rememberKey) {
      if (next) expandedIds.add(rememberKey);
      else expandedIds.delete(rememberKey);
    }
    // 收起后卡片可能已经滚出视口上方，把它拉回可视区
    if (!next) {
      requestAnimationFrame(() => {
        const card = cardRef.current;
        if (card && card.getBoundingClientRect().top < 64) {
          card.scrollIntoView({ block: "nearest", behavior: "smooth" });
        }
      });
    }
  }

  const showToggle = enabled && overflows;
  const collapsed = showToggle && !expanded;
  return { collapsed, expanded, showToggle, toggle };
}
