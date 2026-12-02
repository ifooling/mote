import { useEffect, useRef } from "react";
import { hydrateMermaid } from "./mermaid";

/**
 * 给 dangerouslySetInnerHTML 的 markdown 容器用：每次渲染后把还没处理的
 * ```mermaid 代码块换成图表。已渲染的块带 data-state，会被跳过。
 */
export function useMermaidRef<T extends HTMLElement>() {
  const ref = useRef<T>(null);
  useEffect(() => {
    void hydrateMermaid(ref.current);
  });
  return ref;
}
