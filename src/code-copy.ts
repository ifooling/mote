/**
 * 代码块「复制」按钮：markdown.ts 只负责生成按钮，点击行为在这里统一代理，
 * 这样 memo 卡片、洞察、弹窗都不用各自绑事件。
 */

let installed = false;
const timers = new WeakMap<HTMLButtonElement, ReturnType<typeof setTimeout>>();

const LABEL = "复制";

async function copyText(text: string) {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    /* 非安全上下文或用户拒绝时退回到 execCommand */
  }
  const ta = document.createElement("textarea");
  ta.value = text;
  ta.setAttribute("readonly", "");
  ta.style.cssText = "position:fixed;left:-9999px;top:0;opacity:0";
  document.body.append(ta);
  ta.select();
  let ok = false;
  try {
    ok = document.execCommand("copy");
  } catch {
    ok = false;
  }
  ta.remove();
  return ok;
}

function flash(btn: HTMLButtonElement, ok: boolean) {
  const timer = timers.get(btn);
  if (timer) clearTimeout(timer);
  btn.dataset.state = ok ? "copied" : "failed";
  btn.textContent = ok ? "已复制" : "复制失败";
  timers.set(
    btn,
    setTimeout(() => {
      delete btn.dataset.state;
      btn.textContent = LABEL;
      timers.delete(btn);
    }, 1500),
  );
}

export function installCodeCopy() {
  if (installed) return;
  installed = true;
  document.addEventListener("click", (e) => {
    const target = e.target instanceof Element ? e.target : null;
    const btn = target?.closest("button.code-copy, button.mermaid-copy");
    if (!(btn instanceof HTMLButtonElement)) return;
    const pre = btn.classList.contains("mermaid-copy")
      ? btn.closest(".mermaid-fig")?.querySelector("pre.mermaid-block")
      : btn.closest(".code-block")?.querySelector("pre");
    if (!pre) return;
    // marked 会在 </code> 前补一个换行，复制时去掉
    const text = (pre.textContent ?? "").replace(/\n$/, "");
    void copyText(text).then((ok) => flash(btn, ok));
  });
  // 双击复制/图表按钮时不要让卡片进入编辑态
  document.addEventListener(
    "dblclick",
    (e) => {
      const target = e.target instanceof Element ? e.target : null;
      if (target?.closest("button.code-copy, .mermaid-actions")) e.stopPropagation();
    },
    true,
  );
}
