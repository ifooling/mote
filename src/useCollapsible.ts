import { useEffect, useLayoutEffect, useState, type RefObject } from "react";

/** 内容高度超过该阈值（约 15 行）才触发折叠，与 360px 折叠高度间留出 80px 缓冲，避免只多一两行也折叠 */
const COLLAPSE_TRIGGER_PX = 440;

/**
 * 监听长笔记正文容器的自然高度（.markdown 位于 .markdown-wrap 内，不会被 max-height 限制），
 * 自动响应字体加载、图片撑开、Mermaid 图表渲染与窗口缩放。
 */
export function useCollapsible(
  contentRef: RefObject<HTMLElement | null>,
  cardRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  keyDep: unknown,
) {
  const [overflows, setOverflows] = useState(false);
  const [expanded, setExpanded] = useState(false);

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
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [contentRef, enabled, keyDep]);

  // 切换卡片或取消启用时重置展开态
  useEffect(() => {
    if (!enabled) setExpanded(false);
  }, [enabled]);

  function toggle() {
    setExpanded((prev) => {
      const next = !prev;
      if (!next) {
        requestAnimationFrame(() => {
          const card = cardRef.current;
          if (card && card.getBoundingClientRect().top < 64) {
            card.scrollIntoView({ block: "nearest", behavior: "smooth" });
          }
        });
      }
      return next;
    });
  }

  const showToggle = enabled && overflows;
  const collapsed = showToggle && !expanded;
  return { collapsed, expanded, showToggle, toggle };
}
