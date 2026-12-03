import type { ReactElement } from "react";
import { isValidViewIcon, parseViewIconValue, type LucideIconName } from "../../shared/view-icons";
import {
  IconArchive,
  IconCalendar,
  IconChart,
  IconCheckSquare,
  IconCode,
  IconCompass,
  IconDiamond,
  IconFile,
  IconGlobe,
  IconImage,
  IconLink,
  IconLock,
  IconMessage,
  IconMic,
  IconNotes,
  IconPaperclip,
  IconPin,
  IconSearch,
  IconShare,
  IconSparkles,
  IconTag,
  IconUser,
} from "./Icons";

const MAP: Record<LucideIconName, (p: { size?: number }) => ReactElement> = {
  notes: IconNotes,
  tag: IconTag,
  archive: IconArchive,
  lock: IconLock,
  image: IconImage,
  chart: IconChart,
  calendar: IconCalendar,
  pin: IconPin,
  search: IconSearch,
  code: IconCode,
  link: IconLink,
  "check-square": IconCheckSquare,
  file: IconFile,
  globe: IconGlobe,
  compass: IconCompass,
  diamond: IconDiamond,
  sparkles: IconSparkles,
  user: IconUser,
  mic: IconMic,
  share: IconShare,
  message: IconMessage,
  paperclip: IconPaperclip,
};

/** 统一的视图图标：lucide 名字 → 内置 SVG；emoji / 短文本原样显示；否则默认菱形 */
export function ViewIcon({ icon, size = 15, fallback = "diamond" }: { icon: string | null | undefined; size?: number; fallback?: LucideIconName }) {
  const parsed = parseViewIconValue(icon);
  if (parsed?.kind === "text") {
    if (!isValidViewIcon(parsed.text)) return <IconDiamond size={size} />;
    return <span className="view-icon-text">{parsed.text}</span>;
  }
  const name = parsed?.kind === "lucide" ? parsed.name : fallback;
  const Cmp = MAP[name] ?? IconDiamond;
  return <Cmp size={size} />;
}
