// MCP 服务器：/mcp（Streamable HTTP，无状态）。鉴权用 API Token（Authorization: Bearer）。
import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler } from "agents/mcp/server";
import { z } from "zod";
import type { Env, Scope, User } from "./env";
import { findToken } from "./lib/pat";
import { withChannelTags } from "./auto-tags";
import {
  createMemo,
  getMemo,
  listMemos,
  listTags,
  MemoError,
  resolveMemoId,
  setArchived,
  setPinned,
  trashMemo,
  updateMemo,
  type Memo,
  type MemoSort,
} from "./memo-service";
import { related, scheduleIndex, scheduleRemove, search } from "./search";
import { scheduleWarmLinkMetadata } from "./link-metadata";
import { getInsight, listInsights } from "./insights";
import { parseSearchQuery } from "../shared/search-query";
import { combineFilterNodes, describeFilter, filterStateToNode, type FilterNode } from "../shared/filter";
import { listViews } from "./memo-views";

function formatMemo(m: Memo) {
  const time = new Date(m.createdAt).toISOString();
  const title = m.props?.title ? ` · ${m.props.title}` : "";
  return `[${m.id}] ${time}${m.pinnedAt ? " · 置顶" : ""}${title}${m.tags.length ? " " + m.tags.map((t) => "#" + t).join(" ") : ""}\n${m.content}`;
}

const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });
const fail = (s: string) => ({ content: [{ type: "text" as const, text: s }], isError: true });

function createServer(env: Env, ctx: ExecutionContext, user: User, scopes: Scope[], origin: string) {
  const server = new McpServer({ name: "mote", version: "2.0.0" });
  const can = (s: Scope) => scopes.includes(s);
  const denied = (s: Scope) => fail(`当前 Token 没有 ${s} 权限`);

  server.registerTool(
    "search_memos",
    {
      title: "搜索 memo",
      description:
        "在用户的 mote 笔记（memo）里搜索。传 query 时默认混合检索（关键词 + 语义，按相关度排序），能找到意思相近但用词不同的 memo；tag 不带 #，包含子标签。query 也支持 tag:、-tag:、has:image、has:voice、has:attachment、has:task、is:public、source:wechat、after:7d、pinned: 这些语法。view 可以是保存视图的 id 或名称，会作为基础过滤与排序叠加。都不传时按时间倒序返回最新的 memo，并支持 cursor 翻页。",
      inputSchema: z.object({
        query: z.string().optional().describe("搜索内容，可以是关键词，也可以是一句话"),
        mode: z.enum(["hybrid", "keyword", "semantic"]).optional().describe("检索方式，默认 hybrid"),
        tag: z.string().optional().describe("标签，如 读书 或 project/mote"),
        view: z.string().optional().describe("保存视图的 id 或名称"),
        cursor: z.string().optional().describe("翻页游标（来自上一次返回的 nextCursor）"),
        limit: z.number().int().min(1).max(50).optional().describe("返回条数，默认 20"),
      }),
    },
    async ({ query, mode, tag, view, cursor, limit }) => {
      if (!can("memos:read")) return denied("memos:read");
      const maxLimit = limit ?? 20;
      let viewFilter: FilterNode = { kind: "and", children: [] };
      let viewSort: MemoSort | undefined;
      if (view) {
        const views = await listViews(env.DB, user.id, "token");
        const found = views.find((v) => v.id === view) ?? views.find((v) => v.name === view);
        if (!found) return fail(`没有找到视图：${view}。可用 list_memo_views 查看。`);
        viewFilter = found.filter.root;
        viewSort = found.sort;
      }
      const parsed = parseSearchQuery(query);
      const filter = combineFilterNodes(viewFilter, filterStateToNode(parsed, { includeText: false }));
      if (parsed.text.trim()) {
        const r = await search(env, user.id, {
          q: parsed.text,
          tag,
          filter,
          mode,
          order: viewSort === "relevance" ? undefined : viewSort,
          limit: maxLimit,
          visibility: "token",
        });
        if (!r.memos.length) return text("没有找到匹配的 memo。");
        return text(
          `找到 ${r.memos.length} 条（关键词 ${r.stats.keyword} · 语义 ${r.stats.semantic}）：\n\n` +
            r.memos.map(formatMemo).join("\n\n---\n\n"),
        );
      }
      const r = await listMemos(env.DB, user.id, {
        q: query,
        tag,
        viewFilter,
        sort: viewSort,
        cursor,
        limit: maxLimit,
        visibility: "token",
      });
      // 置顶条目仅在首屏并回最前，且严格遵守 limit 上限
      const memos = [...r.pinned, ...r.memos].slice(0, maxLimit);
      if (!memos.length) return text("没有找到匹配的 memo。");
      const moreHint = r.nextCursor ? `（还有更多，nextCursor: ${r.nextCursor}）` : "";
      return text(`找到 ${memos.length} 条${moreHint}：\n\n` + memos.map(formatMemo).join("\n\n---\n\n"));
    },
  );

  server.registerTool(
    "list_memo_views",
    {
      title: "列出视图",
      description: "列出用户保存的视图，包含 id、名称、筛选摘要和条数；可以把 id 传给 search_memos 的 view 参数。",
      inputSchema: z.object({}),
    },
    async () => {
      if (!can("memos:read")) return denied("memos:read");
      const views = await listViews(env.DB, user.id, "token");
      if (!views.length) return text("还没有保存的视图。");
      return text(
        views
          .map((v) => {
            const summary = describeFilter(v.filter).join("；") || "全部笔记";
            return `[${v.id}] ${v.icon ? v.icon + " " : ""}${v.name} · ${v.count} 条 · 排序 ${v.sort}\n筛选：${summary}`;
          })
          .join("\n\n---\n\n"),
      );
    },
  );

  server.registerTool(
    "get_memo",
    {
      title: "读取 memo",
      description: "按 id 读取一条 memo 的完整内容。",
      inputSchema: z.object({ id: z.string().describe("memo id") }),
    },
    async ({ id }) => {
      if (!can("memos:read")) return denied("memos:read");
      const m = await getMemo(env.DB, user.id, id, { visibility: "token", state: "all" });
      return m ? text(formatMemo(m)) : fail("memo 不存在");
    },
  );

  server.registerTool(
    "add_memo",
    {
      title: "新增 memo",
      description: "新增一条 memo。支持 Markdown；内容里的 #标签 会被自动识别，支持层级 #a/b。",
      inputSchema: z.object({ content: z.string().min(1).describe("memo 内容（Markdown）") }),
    },
    async ({ content }) => {
      if (!can("memos:write")) return denied("memos:write");
      try {
        const m = await createMemo(env.DB, user.id, await withChannelTags(env.DB, user.id, "mcp", content), "mcp");
        scheduleIndex(env, ctx, user.id, m);
        scheduleWarmLinkMetadata(env, ctx, m, origin);
        return text(`已记录 ${m.id}${m.tags.length ? " · " + m.tags.map((t) => "#" + t).join(" ") : ""}`);
      } catch (e) {
        if (e instanceof MemoError) return fail(e.message);
        throw e;
      }
    },
  );

  server.registerTool(
    "update_memo",
    {
      title: "编辑 memo",
      description: "更新一条已有 memo 的完整 Markdown 正文（不可修改隐私笔记或回收站笔记）。",
      inputSchema: z.object({
        id: z.string().describe("memo id"),
        content: z.string().min(1).describe("更新后的完整 Markdown 正文"),
      }),
    },
    async ({ id, content }) => {
      if (!can("memos:write")) return denied("memos:write");
      try {
        const m = await updateMemo(env.DB, user.id, id, content, { visibility: "token" });
        if (!m.archivedAt) scheduleIndex(env, ctx, user.id, m);
        scheduleWarmLinkMetadata(env, ctx, m, origin);
        return text(`已更新 ${m.id}${m.tags.length ? " · " + m.tags.map((t) => "#" + t).join(" ") : ""}`);
      } catch (e) {
        if (e instanceof MemoError) return fail(e.message);
        throw e;
      }
    },
  );

  server.registerTool(
    "archive_memo",
    {
      title: "归档 / 取消归档 memo",
      description: "将一条 memo 归档或取消归档。归档后不会出现在主时间线与默认搜索中。",
      inputSchema: z.object({
        id: z.string().describe("memo id"),
        archived: z.boolean().optional().describe("true 归档（默认），false 取消归档"),
      }),
    },
    async ({ id, archived }) => {
      if (!can("memos:write")) return denied("memos:write");
      const next = archived ?? true;
      try {
        const m = await setArchived(env.DB, user.id, id, next, "token");
        if (next) scheduleRemove(env, ctx, m.id);
        else scheduleIndex(env, ctx, user.id, m);
        return text(`${next ? "已归档" : "已取消归档"} ${m.id}`);
      } catch (e) {
        if (e instanceof MemoError) return fail(e.message);
        throw e;
      }
    },
  );

  server.registerTool(
    "trash_memo",
    {
      title: "移入回收站",
      description: "将一条 memo 软删除移入回收站（保留 30 天，可在网页端恢复）。",
      inputSchema: z.object({
        id: z.string().describe("memo id"),
      }),
    },
    async ({ id }) => {
      if (!can("memos:write")) return denied("memos:write");
      try {
        const { id: resolvedId } = await trashMemo(env.DB, user.id, id, "token");
        scheduleRemove(env, ctx, resolvedId);
        return text(`已移入回收站 ${resolvedId}`);
      } catch (e) {
        if (e instanceof MemoError) return fail(e.message);
        throw e;
      }
    },
  );

  server.registerTool(
    "pin_memo",
    {
      title: "置顶 memo",
      description: "把一条 memo 置顶或取消置顶。置顶的 memo 会单独显示在「全部笔记」时间线最上方。",
      inputSchema: z.object({
        id: z.string().describe("memo id"),
        pinned: z.boolean().optional().describe("true 置顶（默认），false 取消置顶"),
      }),
    },
    async ({ id, pinned }) => {
      if (!can("memos:write")) return denied("memos:write");
      const next = pinned ?? true;
      try {
        const m = await setPinned(env.DB, user.id, id, next, "token");
        return text(`${next ? "已置顶" : "已取消置顶"} ${m.id}`);
      } catch (e) {
        if (e instanceof MemoError) return fail(e.message);
        throw e;
      }
    },
  );

  server.registerTool(
    "get_related",
    {
      title: "相关笔记",
      description: "找出和某条 memo 语义上最相关的其他 memo（基于向量相似度）。",
      inputSchema: z.object({
        id: z.string().describe("memo id"),
        limit: z.number().int().min(1).max(10).optional().describe("返回条数，默认 5"),
      }),
    },
    async ({ id, limit }) => {
      if (!can("memos:read")) return denied("memos:read");
      const resolvedId = await resolveMemoId(env.DB, user.id, id, {
        visibility: "token",
        state: "all",
        allowMissing: true,
      });
      if (!resolvedId) return fail("memo 不存在");
      const list = await related(env, user.id, resolvedId, limit ?? 5, "token");
      if (!list.length) return text("没有找到相关的 memo（可能还没有建立语义索引）。");
      return text(list.map((m) => `相似度 ${m.score}\n${formatMemo(m)}`).join("\n\n---\n\n"));
    },
  );

  server.registerTool(
    "list_insights",
    {
      title: "洞察报告",
      description:
        "列出 mote 按计划生成的洞察报告（反复出现的主题、新的连接、想做未做、值得追问的问题）。传 id 时返回该报告全文，否则返回最近的报告列表和最新一份的全文。",
      inputSchema: z.object({
        id: z.string().optional().describe("报告 id"),
        limit: z.number().int().min(1).max(20).optional().describe("列表条数，默认 5"),
      }),
    },
    async ({ id, limit }) => {
      if (!can("insights:read")) return denied("insights:read");
      const { insights: list } = await listInsights(env.DB, user.id, limit ?? 5);
      const targetId = id ?? list.find((i) => i.status === "ready")?.id;
      const head = list
        .map((i) => `- [${i.id}] ${new Date(i.createdAt).toISOString().slice(0, 10)} ${i.title ?? i.planName ?? ""}（${i.status}）`)
        .join("\n");
      if (!targetId) return text(list.length ? `最近的报告：\n${head}` : "还没有洞察报告。");
      const ins = await getInsight(env.DB, user.id, targetId);
      if (!ins?.content) return text(`最近的报告：\n${head}\n\n报告 ${targetId} 还没有生成完成。`);
      const c = ins.content;
      const cite = (ids: string[]) => ids.join(", ");
      const section = (name: string, items: { title: string; detail: string; memoIds: string[] }[]) =>
        items.length ? `\n## ${name}\n` + items.map((it) => `- ${it.title}：${it.detail.replace(/\n/g, "\n  ")}（memo ${cite(it.memoIds)}）`).join("\n") : "";
      return text(
        (id ? "" : `最近的报告：\n${head}\n\n---\n\n`) +
          `# ${ins.title}\n${c.summary}` +
          section("反复出现的主题", c.themes) +
          section("新的连接", c.connections) +
          section("想做未做", c.unfinished) +
          (c.questions.length ? `\n## 值得追问的问题\n` + c.questions.map((q) => `- ${q.question}（memo ${cite(q.memoIds)}）`).join("\n") : "") +
          `\n\n引用的 memo 可以用 get_memo 读取。`,
      );
    },
  );

  server.registerTool(
    "list_tags",
    {
      title: "列出标签",
      description: "列出全部标签及每个标签下的 memo 数量。",
      inputSchema: z.object({}),
    },
    async () => {
      if (!can("memos:read")) return denied("memos:read");
      const tags = await listTags(env.DB, user.id, "token");
      return text(tags.length ? tags.map((t) => `#${t.tag} (${t.count})`).join("\n") : "还没有标签。");
    },
  );

  return server;
}

export async function handleMcp(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
  // CORS 预检不带鉴权，交给 handler 处理
  if (request.method !== "OPTIONS") {
    const header = request.headers.get("Authorization") ?? "";
    const found = header.startsWith("Bearer ") ? await findToken(env.DB, header.slice(7).trim(), ctx) : null;
    if (!found) {
      return Response.json(
        { error: "需要 API Token：在 mote 设置 › API Token 里新建，然后用 Authorization: Bearer <token> 调用" },
        { status: 401, headers: { "WWW-Authenticate": 'Bearer realm="mote"' } },
      );
    }
    const origin = new URL(request.url).origin;
    return createMcpHandler(() => createServer(env, ctx, found.user, found.scopes, origin), { route: "/mcp" })(
      request,
      env,
      ctx,
    );
  }
  return createMcpHandler(() => new McpServer({ name: "mote", version: "2.0.0" }), { route: "/mcp" })(request, env, ctx);
}
