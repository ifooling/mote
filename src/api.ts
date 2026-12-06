import type { MemoProps } from "../shared/props";
import type { MemoFilter } from "../shared/filter";
import type { LinkMetadata } from "../shared/link-preview";
import type { ImportItem } from "../shared/import-parser";

export type { MemoProps, MemoFilter, LinkMetadata, ImportItem };

export interface Memo {
  id: string;
  content: string;
  createdAt: number;
  updatedAt: number;
  tags: string[];
  /** web | wechat | api | mcp | cli */
  source: string;
  attachments?: Attachment[];
  /** private = 仅自己（默认）；public = 公开主页可见 */
  visibility?: "private" | "public";
  /** 未撤回的分享链接数量 */
  shareCount?: number;
  /** 置顶时间；null = 未置顶。只有「全部笔记」时间线会把置顶条目提到最前 */
  pinnedAt?: number | null;
  /** 归档时间；null = 未归档。归档的 memo 不进主时间线、搜索、公开页 */
  archivedAt?: number | null;
  /** 进回收站的时间；null = 正常。超过 30 天会被定时任务彻底删除 */
  deletedAt?: number | null;
  /** 隐私 memo：content 是遮挡后的文本，原文用 api.rawMemo 取 */
  private?: boolean;
  /** 写入时算好的结构化属性；存量数据补算前为 null */
  props?: MemoProps | null;
}

/** 列表可选的时序排序方式 */
export type ListSort = "newest" | "oldest" | "updated";

/** 保存视图用到的排序：在时序排序之外多一个只对检索有意义的 relevance */
export type MemoViewSort = ListSort | "relevance";

export interface MemoView {
  id: string;
  name: string;
  /** emoji / 短文本 / lucide:name；null = 使用默认图标 */
  icon: string | null;
  /** 内置视图不能编辑 / 删除 / 排序 */
  builtin: boolean;
  filter: MemoFilter;
  sort: MemoViewSort;
  position: number;
  count: number;
  createdAt: number;
  updatedAt: number;
}

export interface PublicMemo {
  id: string;
  content: string;
  createdAt: number;
  updatedAt: number;
  tags: string[];
  attachments: Attachment[];
  authorName: string;
}

export interface SiteSettings {
  enabled: boolean;
  title: string;
  description: string;
}

export interface ShareMeta {
  id: string;
  hasPassword: boolean;
  expiresAt: number | null;
  createdAt: number;
}

export interface MemoShare extends ShareMeta {
  memoId: string;
  url: string;
  token: string;
  lastViewedAt: number | null;
  viewCount: number;
  revokedAt: number | null;
}

export interface OwnerShare extends MemoShare {
  memoExcerpt: string;
  memoCreatedAt: number | null;
  memoVisibility: "private" | "public";
  memoPrivate: boolean;
}

export interface ShareInput {
  password?: string | null;
  expiresInDays?: number | null;
}

export type PublicShareState =
  | { status: "ok"; share: ShareMeta; memo: PublicMemo }
  | { status: "password"; share: ShareMeta; authorName: string; memoCreatedAt: number | null };

export interface AiUsage {
  total: number;
  limit: number;
  plan: "free" | "paid";
  parts: { key: string; label: string; neurons: number }[];
  resetAt: number;
  updatedAt: number;
}

export interface Attachment {
  id: string;
  kind: "image" | "voice";
  mime: string | null;
  durationMs: number | null;
  description: string | null;
  hasFile: boolean;
  playable: boolean;
}

export interface WechatRules {
  autoTag: boolean;
  autoTags: string[];
  keepAudio: boolean;
  replyConfirm: boolean;
  mergeWindow: boolean;
}

export type Channel = "cli" | "api" | "mcp";
export type ChannelTags = Record<Channel, { on: boolean; tags: string[] }>;

export interface WechatState {
  status: "none" | "pending" | "active" | "error" | "unbound";
  botId?: string | null;
  rules: WechatRules;
  lastEventAt?: number | null;
  lastError?: string | null;
  connectedAt?: number | null;
  qrExpiresAt?: number | null;
  mediaEnabled: boolean;
  imageDescriptionEnabled?: boolean;
  /** DO 轮询 alarm 当前是否存活 */
  running?: boolean;
}

export type QrPollStatus =
  | "wait"
  | "scaned"
  | "need_verifycode"
  | "verify_code_blocked"
  | "expired"
  | "confirmed"
  | "already_bound"
  | "error"
  | "none";

export type SearchMode = "hybrid" | "keyword" | "semantic";
export type SearchSort = "relevance" | "time";
/** 列表状态：不传 = 正常笔记；archived = 归档；trash = 回收站 */
export type MemoListState = "archived" | "trash";

export interface SearchMatch {
  keywordRank?: number;
  semanticScore?: number;
}

export interface MemoHit extends Memo {
  match?: SearchMatch;
}

export interface SearchStats {
  total: number;
  keyword: number;
  semantic: number;
}

export interface IndexStatus {
  total: number;
  indexed: number;
  running: boolean;
  jobStatus: string | null;
  jobStartedAt: number | null;
  model: string;
  fusion: string;
}

export type Cadence = "daily" | "weekly" | "monthly" | "custom";
export type Perspective = "balanced" | "patterns" | "actions" | "questions";

export interface InsightPlan {
  id: string;
  name: string;
  cadence: Cadence;
  cron: string;
  time: string | null;
  weekday: number | null;
  monthday: number | null;
  timezone: string;
  scopeTags: string[];
  windowDays: number;
  perspective: Perspective;
  extraPrompt: string;
  model: "workers-ai" | "claude" | "custom";
  delivery: string;
  enabled: boolean;
  nextRunAt: number | null;
  lastRunAt: number | null;
  createdAt: number;
}

export type PlanInput = Partial<Omit<InsightPlan, "id" | "nextRunAt" | "lastRunAt" | "createdAt" | "delivery">>;

export interface InsightItem {
  title: string;
  detail: string;
  memoIds: string[];
}

export interface InsightContent {
  summary: string;
  themes: InsightItem[];
  connections: InsightItem[];
  unfinished: InsightItem[];
  questions: { question: string; why: string; memoIds: string[] }[];
  memos: Record<string, { createdAt: number; excerpt: string }>;
  stats: { window: number; history: number; clusters: number; dropped: number };
}

export interface Insight {
  id: string;
  planId: string | null;
  planName: string | null;
  status: "generating" | "ready" | "failed";
  title: string | null;
  periodStart: number;
  periodEnd: number;
  memoCount: number;
  model: string | null;
  error: string | null;
  feedback: "useful" | "useless" | null;
  readAt: number | null;
  savedMemoId: string | null;
  createdAt: number;
  completedAt: number | null;
  content?: InsightContent | null;
}

export interface AiSettings {
  hasClaudeKey: boolean;
  workersAiModel: string;
  workersAiThinking: boolean;
  claudeModel: string;
  /** 自定义 OpenAI 兼容端点（直连），key 只回是否已设置 */
  customBaseUrl: string | null;
  customModel: string | null;
  hasCustomKey: boolean;
  customReady: boolean;
  /** 各后端关联的计划数 */
  planUsage: { workersAi: number; claude: number; custom: number };
  /** 所有计划统一用哪个后端；混合或没有计划时为 null */
  unifiedModel: "workers-ai" | "claude" | "custom" | null;
  /** 当前默认使用的后端（无计划时也会持久化，新建计划自动采用） */
  defaultModel: "workers-ai" | "claude" | "custom";
  modelDeprecated: boolean;
  needsModelUpdate: boolean;
}

export interface User {
  id: string;
  email: string;
  name: string | null;
  role: "admin" | "member";
}

export interface TagCount {
  tag: string;
  count: number;
}

export interface MonthStats {
  /** YYYY-MM */
  key: string;
  /** 有记录的日期（稀疏）；客户端按天补 0 */
  days: { day: string; count: number }[];
}

export interface Stats {
  totals: { memos: number; tags: number; days: number };
  heatmap: { day: string; count: number }[];
  /** 只在带 month 查询时返回 */
  month?: MonthStats;
}

/** 统计页的完整数据：覆盖全部非回收站笔记（含归档） */
export interface StatsDetail {
  totals: { memos: number; archived: number; tags: number; days: number; chars: number };
  sources: { source: string; count: number }[];
  tags: TagCount[];
  streak: { current: number; longest: number; firstDay: string | null; lastDay: string | null };
  /** 近 12 个月（含本月） */
  months: { month: string; count: number }[];
  /** 近 53 周，按周日到周六排列 */
  heatmap: { day: string; count: number }[];
  attachments: { image: number; voice: number; file: number; total: number };
}

export type AttachmentKind = "image" | "voice" | "file";

/** 附件库条目：带上所属 memo 的摘要，便于跳回原文 */
export interface AttachmentItem {
  id: string;
  memoId: string;
  kind: AttachmentKind;
  mime: string | null;
  size: number | null;
  durationMs: number | null;
  description: string | null;
  createdAt: number;
  hasFile: boolean;
  playable: boolean;
  memoExcerpt: string;
  memoCreatedAt: number;
  memoArchived: boolean;
}

export interface AttachmentLibraryPage {
  attachments: AttachmentItem[];
  nextCursor: string | null;
  counts?: { all: number; image: number; voice: number; file: number };
}

export type Scope = "memos:read" | "memos:write" | "export" | "insights:read";

export interface OnThisDayGroup {
  year: number;
  yearsAgo: number;
  memos: Memo[];
}

export interface OnThisDayResult {
  today: string;
  total: number;
  years: OnThisDayGroup[];
}

export interface RandomReviewResult {
  memos: Memo[];
  totalEligible: number;
}

export type BatchMemoAction = "archive" | "unarchive" | "trash" | "restore" | "purge" | "addTag" | "removeTag";

export type UsageStatus = "ok" | "stale" | "error" | "unavailable";
export type UsagePeriod = "day" | "month" | "instant";
export type UsageGroup = "ai" | "d1" | "vectorize" | "r2" | "do" | "workflows" | "workers";
export type UsageUnit =
  | "neurons"
  | "rows"
  | "dimensions"
  | "steps"
  | "requests"
  | "gbSeconds"
  | "bytes"
  | "ops";

export interface UsagePart {
  key: string;
  label: string;
  value: number;
}

export interface UsageMetric {
  key: string;
  label: string;
  group: UsageGroup;
  period: UsagePeriod;
  unit: UsageUnit;
  used: number;
  limit: number;
  own?: number;
  parts?: UsagePart[];
  status: UsageStatus;
  updatedAt: number;
  resetAt?: number;
  priority: "p0" | "p1";
}

export interface UsageSnapshot {
  plan: "free" | "paid";
  metrics: UsageMetric[];
  updatedAt: number;
  partial: boolean;
}

export interface ApiToken {
  id: string;
  name: string;
  prefix: string;
  scopes: Scope[];
  lastUsedAt: number | null;
  expiresAt: number | null;
  createdAt: number;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
    public retryAfter?: number,
  ) {
    super(message);
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  // FormData 要由浏览器自己带 multipart boundary，只有 JSON 字符串才手动指定
  const headers = new Headers(init?.headers);
  if (typeof init?.body === "string" && !headers.has("Content-Type")) headers.set("Content-Type", "application/json");
  const res = await fetch(`/api${path}`, {
    ...init,
    headers,
    credentials: "same-origin",
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const body = data as { error?: string; retryAfter?: number };
    throw new ApiError(res.status, body.error ?? res.statusText, body.retryAfter);
  }
  return data as T;
}

const json = (body: unknown) => JSON.stringify(body);

/** 待上传的图片：id 先写进正文，发送时再连同文件一起上传 */
export interface UploadImage {
  id: string;
  file: File;
}

/** 有图片时走 multipart：正文和图片一次提交，服务端不用先建一条空 memo */
function memoBody(content: string, images?: UploadImage[]) {
  if (!images?.length) return json({ content });
  const form = new FormData();
  form.set("content", content);
  // 第三个参数是 multipart 里的文件名：服务端据此用浏览器生成的附件 id，正文里的 URL 才能对上
  for (const img of images) form.append("images", img.file, img.id);
  return form;
}

function qs(params: Record<string, string | number | undefined | null>) {
  const p = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== "") p.set(k, String(v));
  const s = p.toString();
  return s ? `?${s}` : "";
}

export const api = {
  status: () => request<{ needsSetup: boolean; setupTokenRequired: boolean }>("/auth/status"),
  me: () => request<{ user: User }>("/auth/me"),
  setup: (body: { email: string; password: string; name?: string; setupToken?: string }) =>
    request("/auth/setup", { method: "POST", body: json(body) }),
  login: (email: string, password: string) =>
    request("/auth/login", { method: "POST", body: json({ email, password }) }),
  logout: () => request("/auth/logout", { method: "POST" }),

  listMemos: (
    params: { q?: string; tag?: string; view?: string; order_by?: MemoViewSort; cursor?: string | null; mode?: SearchMode; sort?: SearchSort; visibility?: "public"; state?: MemoListState; day?: string; tz?: number; limit?: number },
    opts?: { signal?: AbortSignal },
  ) =>
    request<{ memos: MemoHit[]; pinned?: MemoHit[]; nextCursor: string | null; stats?: SearchStats }>(
      `/memos${qs(params)}`,
      opts?.signal ? { signal: opts.signal } : undefined,
    ),
  related: (id: string) => request<{ memos: (Memo & { score: number })[] }>(`/memos/${id}/related`),
  searchStatus: () => request<IndexStatus>("/search/status"),
  reindex: (full: boolean) => request<IndexStatus>("/search/reindex", { method: "POST", body: json({ full }) }),
  createMemo: (content: string, images?: UploadImage[]) => request<{ memo: Memo }>("/memos", { method: "POST", body: memoBody(content, images) }),
  updateMemo: (id: string, content: string, images?: UploadImage[]) =>
    request<{ memo: Memo }>(`/memos/${id}`, { method: "PATCH", body: memoBody(content, images) }),
  deleteMemo: (id: string) => request<{ ok: true; deletedAt: number }>(`/memos/${id}`, { method: "DELETE" }),
  /** 彻底删除（回收站里手动清空） */
  purgeMemo: (id: string) => request<{ ok: true; permanent: true }>(`/memos/${id}?permanent=1`, { method: "DELETE" }),
  /** 归档 / 取消归档 */
  archiveMemo: (id: string, archived = true) =>
    request<{ memo: Memo }>(`/memos/${id}/archive`, { method: "PATCH", body: json({ archived }) }),
  /** 从回收站恢复 */
  restoreMemo: (id: string) => request<{ memo: Memo }>(`/memos/${id}/restore`, { method: "PATCH" }),
  /** 侧栏的归档 / 回收站条数 */
  memoCounts: () => request<{ archived: number; trash: number }>("/memos/counts"),
  rawMemo: (id: string) => request<{ content: string }>(`/memos/${id}/raw`),
  setLabel: (id: string, label: string, value: boolean) =>
    request<{ memo: Memo }>(`/memos/${id}/labels/${label}`, { method: "PUT", body: json({ value }) }),

  setVisibility: (id: string, visibility: "private" | "public") =>
    request<{ memo: Memo }>(`/memos/${id}/visibility`, { method: "PATCH", body: json({ visibility }) }),
  /** 置顶 / 取消置顶（只影响「全部笔记」时间线） */
  setPinned: (id: string, pinned: boolean) =>
    request<{ memo: Memo }>(`/memos/${id}/pin`, { method: "PATCH", body: json({ pinned }) }),
  listMemoShares: (id: string) => request<{ shares: MemoShare[] }>(`/memos/${id}/shares`),
  createShare: (id: string, body: ShareInput) =>
    request<{ share: MemoShare }>(`/memos/${id}/shares`, { method: "POST", body: json(body) }),
  updateShare: (id: string, body: ShareInput) =>
    request<{ share: MemoShare }>(`/shares/${id}`, { method: "PATCH", body: json(body) }),
  revokeShare: (id: string) => request(`/shares/${id}`, { method: "DELETE" }),
  listShares: () => request<{ shares: OwnerShare[] }>("/shares"),
  publicSettings: () => request<{ settings: SiteSettings; canEdit: boolean }>("/settings/public"),
  savePublicSettings: (body: Partial<SiteSettings>) =>
    request<{ settings: SiteSettings }>("/settings/public", { method: "PUT", body: json(body) }),
  defaultVisibility: () => request<{ defaultVisibility: "private" | "public" }>("/settings/default-visibility"),
  saveDefaultVisibility: (defaultVisibility: "private" | "public") =>
    request<{ defaultVisibility: "private" | "public" }>("/settings/default-visibility", {
      method: "PUT",
      body: json({ defaultVisibility }),
    }),

  publicSite: () => request<SiteSettings>("/public/site"),
  publicExplore: (params: { tag?: string; cursor?: string | null; limit?: number }) =>
    request<{ memos: PublicMemo[]; nextCursor: string | null; tags: TagCount[]; site: SiteSettings }>(
      `/public/explore${qs(params)}`,
    ),
  publicMemo: (id: string) => request<{ memo: PublicMemo; site: SiteSettings }>(`/public/memos/${encodeURIComponent(id)}`),
  publicShare: (token: string) => request<PublicShareState>(`/public/shares/${encodeURIComponent(token)}`),
  unlockShare: (token: string, password: string) =>
    request<{ status: "ok"; share: ShareMeta; memo: PublicMemo }>(`/public/shares/${encodeURIComponent(token)}/unlock`, {
      method: "POST",
      body: json({ password }),
    }),
  lockShare: (token: string) =>
    request<{ ok: true }>(`/public/shares/${encodeURIComponent(token)}/lock`, { method: "POST" }),
  publicAttachmentUrl: (id: string, shareId?: string, playback = false) => {
    const q = new URLSearchParams();
    if (shareId) q.set("share", shareId);
    if (playback) q.set("playback", "1");
    const s = q.toString();
    return `/api/public/attachments/${id}${s ? `?${s}` : ""}`;
  },
  /** 链接预览：单条获取 / 批量获取（仿 memos GetLinkMetadata / BatchGetLinkMetadata） */
  linkMetadata: (url: string) =>
    request<{ metadata: LinkMetadata | null }>(`/link-metadata${qs({ url })}`),
  batchLinkMetadata: (urls: string[]) =>
    request<{ metadata: Record<string, LinkMetadata | null> }>("/link-metadata/batch", {
      method: "POST",
      body: json({ urls }),
    }),
  /** 公开页 / 分享页：只读链接预览缓存，不触发上游抓取 */
  publicBatchLinkMetadata: (urls: string[], shareId?: string) =>
    request<{ metadata: Record<string, LinkMetadata | null> }>("/public/link-metadata/batch", {
      method: "POST",
      body: json(shareId ? { urls, shareId } : { urls }),
    }),
  /** 保存视图 */
  views: () => request<{ views: MemoView[] }>(`/views?tz=${new Date().getTimezoneOffset()}`),
  createView: (body: { name: string; filter: MemoFilter; sort: MemoViewSort; icon?: string | null }) =>
    request<{ view: MemoView }>("/views", { method: "POST", body: json(body) }),
  updateView: (id: string, body: { name?: string; filter?: MemoFilter; sort?: MemoViewSort; icon?: string | null }) =>
    request<{ view: MemoView }>(`/views/${id}`, { method: "PATCH", body: json(body) }),
  getView: (id: string) => request<{ view: MemoView }>(`/views/${id}`),
  validateView: (filter: MemoFilter) =>
    request<{ ok: true; count: number }>(`/views/validate?tz=${new Date().getTimezoneOffset()}`, {
      method: "POST",
      body: json({ filter }),
    }),
  previewView: (filter: MemoFilter) =>
    request<{ count: number; memos: Memo[] }>(`/views/preview?tz=${new Date().getTimezoneOffset()}`, {
      method: "POST",
      body: json({ filter }),
    }),
  deleteView: (id: string) => request<{ ok: true }>(`/views/${id}`, { method: "DELETE" }),
  reorderViews: (ids: string[]) =>
    request<{ views: MemoView[] }>(`/views/order?tz=${new Date().getTimezoneOffset()}`, {
      method: "PUT",
      body: json({ ids }),
    }),
  tags: () => request<{ tags: TagCount[] }>("/tags"),
  stats: (month?: string) =>
    request<Stats>(`/stats?tz=${new Date().getTimezoneOffset()}${month ? `&month=${encodeURIComponent(month)}` : ""}`),
  /** 统计页：总数、来源、标签 Top、连续天数、月度趋势与年度热力图 */
  statsDetail: () => request<StatsDetail>(`/stats/detail?tz=${new Date().getTimezoneOffset()}`),
  /** 附件库：kind = all | image | voice | file，cursor 为 "<created_at>_<id>" */
  attachmentLibrary: (params: { kind?: AttachmentKind | "all"; cursor?: string | null; limit?: number }) =>
    request<AttachmentLibraryPage>(`/attachments${qs(params)}`),
  changePassword: (current: string, next: string) =>
    request("/auth/password", { method: "POST", body: json({ current, next }) }),
  sessions: () => request<{ count: number }>("/auth/sessions"),
  revokeOtherSessions: () => request<{ revoked: number }>("/auth/sessions/revoke-others", { method: "POST" }),

  listTokens: () => request<{ tokens: ApiToken[] }>("/tokens"),
  createToken: (body: { name: string; scopes: Scope[]; expiresInDays: number | null }) =>
    request<{ token: string; info: ApiToken }>("/tokens", { method: "POST", body: json(body) }),
  revokeToken: (id: string) => request(`/tokens/${id}`, { method: "DELETE" }),

  getDevice: (code: string) =>
    request<{ clientName: string; scopes: Scope[]; status: string }>(`/device/${encodeURIComponent(code)}`),
  approveDevice: (code: string, approve: boolean) =>
    request(`/device/${encodeURIComponent(code)}`, { method: "POST", body: json({ approve }) }),

  getMemo: (id: string) => request<{ memo: Memo }>(`/memos/${id}`),

  listPlans: () => request<{ plans: InsightPlan[] }>("/insights/plans"),
  createPlan: (body: PlanInput) => request<{ plan: InsightPlan }>("/insights/plans", { method: "POST", body: json(body) }),
  updatePlan: (id: string, body: PlanInput) =>
    request<{ plan: InsightPlan }>(`/insights/plans/${id}`, { method: "PATCH", body: json(body) }),
  deletePlan: (id: string) => request(`/insights/plans/${id}`, { method: "DELETE" }),
  runPlan: (id: string) => request<{ id: string; alreadyRunning?: boolean }>(`/insights/plans/${id}/run`, { method: "POST" }),
  listInsights: () => request<{ insights: Insight[]; unread: number }>("/insights"),
  getInsight: (id: string) => request<{ insight: Insight }>(`/insights/${id}`),
  insightFeedback: (id: string, feedback: "useful" | "useless" | null) =>
    request(`/insights/${id}/feedback`, { method: "POST", body: json({ feedback }) }),
  saveInsight: (id: string) => request<{ memoId: string }>(`/insights/${id}/save`, { method: "POST" }),
  deleteInsight: (id: string) => request(`/insights/${id}`, { method: "DELETE" }),
  aiSettings: () => request<AiSettings>("/settings/ai"),
  saveAiSettings: (body: {
    anthropicKey?: string | null;
    workersAiModel?: string;
    workersAiThinking?: boolean;
    customBaseUrl?: string | null;
    customModel?: string | null;
    customKey?: string | null;
  }) => request<AiSettings>("/settings/ai", { method: "PUT", body: json(body) }),
  setClaudeKey: (anthropicKey: string | null) =>
    request<AiSettings>("/settings/ai", { method: "PUT", body: json({ anthropicKey }) }),
  /** 测试自定义端点：会真实发一次极短请求（消耗你自己的额度） */
  testCustomEndpoint: (body: { baseUrl?: string; model?: string; key?: string }) =>
    request<{ ok: boolean; error?: string }>("/settings/ai/test-custom", { method: "POST", body: json(body) }),
  /** 统一切换：把启用中的计划都改成这个后端 */
  unifiedModel: (model: InsightPlan["model"]) =>
    request<{ settings: AiSettings; updated: number }>("/settings/ai/unified-model", {
      method: "PUT",
      body: json({ model }),
    }),

  autoTags: () => request<ChannelTags>("/settings/auto-tags"),
  setAutoTags: (patch: Partial<ChannelTags>) =>
    request<ChannelTags>("/settings/auto-tags", { method: "PUT", body: json(patch) }),

  aiUsage: () => request<{ usage: AiUsage | null }>("/usage/ai"),
  usage: (refresh = false) => request<{ usage: UsageSnapshot | null }>(`/usage${refresh ? "?refresh=1" : ""}`),

  wechat: () => request<WechatState>("/wechat"),
  wechatQrcode: () => request<{ qrContent: string; expiresAt: number }>("/wechat/qrcode", { method: "POST" }),
  wechatQrStatus: () => request<{ status: QrPollStatus; retry?: boolean; error?: string }>("/wechat/qrcode/status"),
  wechatVerify: (code: string) => request("/wechat/qrcode/verify", { method: "POST", body: json({ code }) }),
  wechatRules: (rules: Partial<WechatRules>) =>
    request<{ rules: WechatRules }>("/wechat/rules", { method: "PATCH", body: json(rules) }),
  wechatResume: () => request<{ ok: true }>("/wechat/resume", { method: "POST" }),
  wechatUnbind: () => request("/wechat", { method: "DELETE" }),
  /** 单个附件：目前只有删除，读取直接拼 attachmentUrl */
  deleteAttachment: (id: string) => request<{ memo: Memo }>(`/attachments/${id}`, { method: "DELETE" }),
  uploadSettings: () => request<{ describe: boolean; enabled?: boolean }>("/settings/uploads"),
  saveUploadSettings: (describe: boolean) =>
    request<{ describe: boolean; enabled?: boolean }>("/settings/uploads", { method: "PUT", body: json({ describe }) }),
  attachmentUrl: (id: string, playback = false) => `/api/attachments/${id}${playback ? "?playback=1" : ""}`,

  exportUrl: (params: { tag?: string; view?: string; format: "md" | "json"; private?: "raw" }) =>
    `/api/export${qs({ ...params, tz: new Date().getTimezoneOffset() })}`,

  /** 批量导入笔记（前端解析后分批提交） */
  importMemos: (body: { items: ImportItem[]; extraTag?: string; dedupe?: boolean }) =>
    request<{ imported: number; skipped: number; invalid: number }>("/memos/import", {
      method: "POST",
      body: json(body),
    }),

  /** 批量操作（归档 / 取消归档 / 回收站 / 恢复 / 彻底删除 / 增删标签） */
  batchMemos: (body: { ids: string[]; action: BatchMemoAction; tag?: string }) =>
    request<{ affected: number; skipped: number }>("/memos/batch", {
      method: "POST",
      body: json(body),
    }),

  /** 一键清空回收站 */
  emptyTrash: () => request<{ purged: number; remaining: number }>("/memos/trash", { method: "DELETE" }),

  /** 标签重命名 / 合并与删除 */
  renameTag: (from: string, to: string) =>
    request<{ updated: number; merged: boolean; from: string; to: string }>("/tags/rename", {
      method: "POST",
      body: json({ from, to }),
    }),
  deleteTag: (tag: string) =>
    request<{ updated: number; skipped: number; tag: string }>("/tags/delete", {
      method: "POST",
      body: json({ tag }),
    }),

  /** 回顾：那年今日 & 随机漫步 */
  reviewOnThisDay: () =>
    request<OnThisDayResult>(`/review/on-this-day?tz=${new Date().getTimezoneOffset()}`),
  reviewRandom: (params: { tag?: string; limit?: number; exclude?: string[] } = {}) =>
    request<RandomReviewResult>(
      `/review/random${qs({
        tag: params.tag,
        limit: params.limit,
        exclude: params.exclude?.length ? params.exclude.join(",") : undefined,
      })}`,
    ),
};
