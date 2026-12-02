import { useEffect, useState } from "react";

export type ThemePref = "system" | "light" | "dark";
export type PalettePref = "sage" | "indigo" | "clay";

export const PALETTE_OPTIONS: { key: PalettePref; label: string; swatch: string }[] = [
  { key: "sage", label: "松烟素笺", swatch: "#2F6F5E" },
  { key: "indigo", label: "青岚靛墨", swatch: "#4458B8" },
  { key: "clay", label: "陶釉暖茶", swatch: "#B35737" },
];

export const PALETTE_LABEL: Record<PalettePref, string> = {
  sage: "松烟素笺",
  indigo: "青岚靛墨",
  clay: "陶釉暖茶",
};

function readTheme(): ThemePref {
  try {
    const t = localStorage.getItem("theme");
    return t === "light" || t === "dark" ? t : "system";
  } catch {
    return "system";
  }
}

function readPalette(): PalettePref {
  try {
    const p = localStorage.getItem("palette");
    return p === "indigo" || p === "clay" ? p : "sage";
  } catch {
    return "sage";
  }
}

export function useTheme() {
  const [theme, setTheme] = useState<ThemePref>(readTheme);
  const [palette, setPalette] = useState<PalettePref>(readPalette);

  useEffect(() => {
    const root = document.documentElement;
    if (theme === "system") delete root.dataset.theme;
    else root.dataset.theme = theme;
    try {
      if (theme === "system") localStorage.removeItem("theme");
      else localStorage.setItem("theme", theme);
    } catch {
      /* 存储不可用时忽略 */
    }
  }, [theme]);

  useEffect(() => {
    const root = document.documentElement;
    if (palette === "sage") delete root.dataset.palette;
    else root.dataset.palette = palette;
    try {
      if (palette === "sage") localStorage.removeItem("palette");
      else localStorage.setItem("palette", palette);
    } catch {
      /* 存储不可用时忽略 */
    }
  }, [palette]);

  const toggle = () => setTheme((t) => (t === "system" ? "light" : t === "light" ? "dark" : "system"));
  const cyclePalette = () =>
    setPalette((p) => (p === "sage" ? "indigo" : p === "indigo" ? "clay" : "sage"));

  return { theme, toggle, palette, setPalette, cyclePalette };
}
