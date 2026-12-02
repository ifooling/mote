// 视图（Lens）定义：目前仅保留手动标记的「隐私」视图。

export interface Lens {
  key: string;
  name: string;
}

export const LENSES: Lens[] = [
  {
    key: "private",
    name: "隐私",
  },
];

export const lensByKey = (key: string) => LENSES.find((l) => l.key === key);
