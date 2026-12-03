// 内置视图：和用户保存的视图走同一套模型，只是不能编辑 / 删除。
// 「隐私」以前是独立的 lens，这里保留 id 兼容旧链接（#lens=private → #view=builtin-private）。
import type { MemoFilter } from "../shared/filter";
import { lucideIcon } from "../shared/view-icons";
import type { MemoSort } from "./memo-service";

export interface BuiltinView {
  id: string;
  name: string;
  icon: string;
  filter: MemoFilter;
  sort: MemoSort;
}

export const PRIVATE_VIEW_ID = "builtin-private";

export const BUILTIN_VIEWS: BuiltinView[] = [
  {
    id: PRIVATE_VIEW_ID,
    name: "隐私",
    icon: lucideIcon("lock"),
    sort: "newest",
    filter: {
      version: 1,
      root: { kind: "condition", field: "is_private", op: "eq", value: true },
    },
  },
];

export function builtinView(id: string): BuiltinView | undefined {
  return BUILTIN_VIEWS.find((view) => view.id === id);
}

/** 旧 lens 参数 → 内置视图 id；不支持其他 lens */
export function legacyLensToView(lens: string | undefined): string | undefined {
  return lens === "private" ? PRIVATE_VIEW_ID : undefined;
}
