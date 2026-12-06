import type { InsightPlan } from "./api";

const WEEKDAYS = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

/** 将洞察计划调度规则格式化为可读中文（抽离自 Insights.tsx，避免设置页静态引入整套 Markdown/Mermaid 栈） */
export function describeSchedule(p: InsightPlan) {
  if (p.cadence === "daily") return `每天 ${p.time}`;
  if (p.cadence === "weekly") return `每${WEEKDAYS[p.weekday ?? 0]} ${p.time}`;
  if (p.cadence === "monthly") return `每月 ${p.monthday} 号 ${p.time}`;
  return `cron ${p.cron}`;
}
