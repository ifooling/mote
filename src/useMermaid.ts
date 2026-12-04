import { useEffect, useRef } from "react";
import { hydrateMermaid } from "./mermaid";

const ALWAYS = Symbol("always");

/**
 * 给 dangerouslySetInnerHTML 的 markdown 容器用：当 dep（如渲染后的 html）变化时，
 * 把还没处理的 ```mermaid 代码块换成图表，避免无关重渲染反复扫 DOM。
 */
export function useMermaidRef<T extends HTMLElement>(dep: unknown = ALWAYS) {
  const ref = useRef<T>(null);
  const lastDepRef = useRef<unknown>(undefined);
  useEffect(() => {
    if (dep !== ALWAYS && Object.is(lastDepRef.current, dep)) return;
    lastDepRef.current = dep;
    void hydrateMermaid(ref.current);
  });
  return ref;
}
