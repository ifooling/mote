#!/usr/bin/env node
// mote CLI：mote login / add / search / tags / export / whoami / logout
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { execFile } from "node:child_process";
import { createInterface } from "node:readline/promises";

const CONFIG_DIR = join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "mote");
const CONFIG_FILE = join(CONFIG_DIR, "config.json");

interface Config {
  host: string;
  token?: string;
}

interface Memo {
  id: string;
  content: string;
  createdAt: number;
  tags: string[];
  /** 置顶时间；null 表示未置顶 */
  pinnedAt?: number | null;
}

const HELP = `mote — 在终端里记录、检索和管理 memo

用法：
  mote login [--host <url>]           打开浏览器授权，保存 Token；第一次登录需填写服务地址
  mote add [内容]                     新增 memo；不带内容时读取标准输入（支持管道）
  mote get <id> [--json]              读取单条 memo 完整内容
  mote search [关键词] [选项]          搜索或浏览列表
      --tag, -t <t>                   按标签筛选
      --view <id>                     按保存视图筛选
      --mode hybrid|keyword|semantic  检索模式
      --sort relevance|time           排序方式
      --state active|archived|trash   列表状态
      --cursor <c>                    翻页游标
      --limit, -n <n>                 返回条数（默认 20）
      --json                          输出 JSON
  mote related <id> [-n <n>] [--json] 查看相关笔记
  mote pin <id> / unpin <id>          置顶 / 取消置顶
  mote archive <id> / unarchive <id>  归档 / 取消归档
  mote rm <id> [--permanent]          移入回收站（加 --permanent 彻底删除）
  mote restore <id>                   从回收站恢复
  mote tags                           列出标签和数量
  mote views                          列出保存视图
  mote export [--tag <t>] [--view <id>] [--query <q>] [--format md|json] [-o <文件>]
  mote whoami                         查看当前登录
  mote logout                         删除本地保存的 Token

环境变量：MOTE_HOST、MOTE_TOKEN 可覆盖配置文件（${CONFIG_FILE}）。`;

async function loadConfig(): Promise<Config> {
  let file: Partial<Config> = {};
  try {
    file = JSON.parse(await readFile(CONFIG_FILE, "utf8"));
  } catch {
    /* 没有配置文件 */
  }
  return {
    host: normalizeHost(process.env.MOTE_HOST || file.host || ""),
    token: process.env.MOTE_TOKEN || file.token,
  };
}

async function saveConfig(cfg: Config) {
  await mkdir(CONFIG_DIR, { recursive: true, mode: 0o700 });
  await writeFile(CONFIG_FILE, JSON.stringify(cfg, null, 2) + "\n", { mode: 0o600 });
}

function die(msg: string): never {
  console.error(`mote: ${msg}`);
  process.exit(1);
}

/** 补全协议、去掉末尾斜杠；空字符串表示未设置 */
function normalizeHost(raw: string): string {
  const v = raw.trim().replace(/\/+$/, "");
  if (!v) return "";
  // 没写协议时默认 https；本机地址默认 http（本地开发）
  const local = /^(localhost|127\.0\.0\.1|\[::1\])(:|\/|$)/i.test(v);
  const withScheme = /^https?:\/\//i.test(v) ? v : `${local ? "http" : "https"}://${v}`;
  try {
    const u = new URL(withScheme);
    return u.origin + u.pathname.replace(/\/+$/, "");
  } catch {
    die(`服务地址无效：${raw}`);
  }
}

/** 第一次登录且没给 --host 时，在终端里询问服务地址 */
async function askHost(): Promise<string> {
  if (!process.stdin.isTTY) die("未设置服务地址，请运行 mote login --host <你的 mote 地址>");
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await rl.question("mote 服务地址（例如 https://mote.example.workers.dev）：");
    const host = normalizeHost(answer);
    if (!host) die("未填写服务地址");
    return host;
  } finally {
    rl.close();
  }
}

async function api<T>(cfg: Config, path: string, init: RequestInit = {}): Promise<T> {
  if (!cfg.host) die("未设置服务地址，请先运行 mote login --host <你的 mote 地址>");
  if (!cfg.token) die("未登录，请先运行 mote login");
  const res = await fetch(cfg.host + "/api" + path, {
    ...init,
    signal: init.signal ?? AbortSignal.timeout(30_000),
    headers: {
      Authorization: `Bearer ${cfg.token}`,
      "Content-Type": "application/json",
      "X-Mote-Source": "cli",
      ...init.headers,
    },
  }).catch((e) => {
    if (e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError")) {
      die(`请求超时（30 秒）：${cfg.host}`);
    }
    die(`无法连接 ${cfg.host}，请检查网络或重新运行 mote login --host <地址>`);
  });
  if (!res.ok) {
    const data = (await res.json().catch(() => ({}))) as { error?: string };
    if (res.status === 401) die(`${data.error ?? "未授权"}，请重新运行 mote login`);
    die(data.error ?? `${res.status} ${res.statusText}`);
  }
  return res as unknown as T;
}

async function json<T>(cfg: Config, path: string, init?: RequestInit): Promise<T> {
  const res = await api<Response>(cfg, path, init);
  return (await res.json()) as T;
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return "";
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function openBrowser(url: string, expectedOrigin?: string) {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return;
  if (expectedOrigin && parsed.origin !== expectedOrigin) return;
  const safeUrl = parsed.toString();
  const ignore = () => {
    /* 打不开就让用户手动访问 */
  };
  if (process.platform === "darwin") {
    execFile("open", [safeUrl], ignore);
  } else if (process.platform === "win32") {
    // 使用 rundll32 直接交由系统打开 URL，绕开 cmd.exe，防止命令注入与 & 参数截断
    execFile("rundll32.exe", ["url.dll,FileProtocolHandler", safeUrl], ignore);
  } else {
    execFile("xdg-open", [safeUrl], ignore);
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function formatTime(ts: number) {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

const dim = (s: string) => (process.stdout.isTTY ? `\x1b[2m${s}\x1b[0m` : s);

function printMemo(m: Memo) {
  console.log(dim(`${formatTime(m.createdAt)}  ${m.id.slice(0, 8)}${m.pinnedAt ? "  置顶" : ""}`));
  console.log(m.content);
  console.log();
}

// ---------- 命令 ----------

async function login(args: string[]) {
  const { values } = parseArgs({ args, options: { host: { type: "string" } } });
  const cfg = await loadConfig();
  const host = normalizeHost(values.host ?? "") || cfg.host || (await askHost());
  const res = await fetch(`${host}/api/device/code`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ client_name: `CLI · ${hostname()}` }),
  }).catch(() => die(`无法连接 ${host}，请检查地址是否正确`));
  if (!res.ok) die(`无法连接 ${host}（${res.status}），请检查地址是否正确`);
  const d = (await res.json()) as {
    device_code: string;
    user_code: string;
    verification_uri_complete: string;
    expires_in: number;
    interval: number;
  };
  console.log(`请在浏览器中确认登录，代码：${d.user_code}`);
  console.log(d.verification_uri_complete);
  openBrowser(d.verification_uri_complete, new URL(host).origin);

  const deadline = Date.now() + d.expires_in * 1000;
  let intervalMs = Math.max(1, d.interval || 3) * 1000;
  while (Date.now() < deadline) {
    await sleep(intervalMs);
    const r = await fetch(`${host}/api/device/token`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ device_code: d.device_code }),
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    if (!r) continue;
    const body = (await r.json().catch(() => ({}))) as { access_token?: string; error?: string };
    if (body.access_token) {
      await saveConfig({ host, token: body.access_token });
      console.log(`已登录 ${host}，Token 保存在 ${CONFIG_FILE}`);
      return;
    }
    if (body.error === "slow_down" || r.status === 429) {
      intervalMs = Math.min(intervalMs + 2000, 15_000);
      continue;
    }
    if (body.error === "access_denied") die("登录请求被拒绝");
    if (body.error === "expired_token") die("代码已过期，请重新运行 mote login");
  }
  die("等待超时，请重新运行 mote login");
}

async function add(args: string[]) {
  const cfg = await loadConfig();
  const content = (args.join(" ") || (await readStdin())).trim();
  if (!content) die("内容为空。用法：mote add <内容> 或 echo 内容 | mote add");
  const { memo } = await json<{ memo: Memo }>(cfg, "/memos", { method: "POST", body: JSON.stringify({ content }) });
  console.log(`已记录 ${memo.id.slice(0, 8)}${memo.tags.length ? " · " + memo.tags.map((t) => "#" + t).join(" ") : ""}`);
}

async function getCmd(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { json: { type: "boolean" } },
  });
  const id = positionals[0];
  if (!id) die("用法：mote get <memo id> [--json]");
  const cfg = await loadConfig();
  const { memo } = await json<{ memo: Memo }>(cfg, `/memos/${encodeURIComponent(id)}`);
  if (values.json) return console.log(JSON.stringify(memo, null, 2));
  printMemo(memo);
}

async function search(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      tag: { type: "string", short: "t" },
      view: { type: "string" },
      mode: { type: "string" },
      sort: { type: "string" },
      state: { type: "string" },
      cursor: { type: "string" },
      limit: { type: "string", short: "n" },
      json: { type: "boolean" },
    },
  });
  const cfg = await loadConfig();
  const qs = new URLSearchParams();
  if (positionals.length) qs.set("q", positionals.join(" "));
  if (values.tag) qs.set("tag", values.tag.replace(/^#/, ""));
  if (values.view) qs.set("view", values.view);
  if (values.mode) qs.set("mode", values.mode);
  if (values.sort) qs.set("sort", values.sort);
  if (values.state) qs.set("state", values.state);
  if (values.cursor) qs.set("cursor", values.cursor);
  qs.set("tz", String(new Date().getTimezoneOffset()));
  qs.set("limit", values.limit || "20");
  const r = await json<{ memos: Memo[]; pinned?: Memo[]; nextCursor: string | null }>(cfg, `/memos?${qs}`);
  // 网页端的置顶区是单独字段，CLI 直接并回列表最前面
  const memos = [...(r.pinned ?? []), ...r.memos];
  if (values.json) return console.log(JSON.stringify({ memos, nextCursor: r.nextCursor }, null, 2));
  if (!memos.length) return console.log("没有匹配的 memo");
  for (const m of memos) printMemo(m);
  if (r.nextCursor) console.log(dim(`（还有更多，可用 --cursor ${r.nextCursor} 继续翻页）`));
}

async function relatedCmd(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { limit: { type: "string", short: "n" }, json: { type: "boolean" } },
  });
  const id = positionals[0];
  if (!id) die("用法：mote related <memo id> [-n <n>] [--json]");
  const cfg = await loadConfig();
  const qs = new URLSearchParams({ limit: values.limit || "5" });
  const r = await json<{ memos: (Memo & { score: number })[] }>(
    cfg,
    `/memos/${encodeURIComponent(id)}/related?${qs}`,
  );
  if (values.json) return console.log(JSON.stringify(r.memos, null, 2));
  if (!r.memos.length) return console.log("没有找到相关的 memo");
  for (const m of r.memos) {
    console.log(dim(`相似度 ${m.score}`));
    printMemo(m);
  }
}

async function pin(args: string[], pinned: boolean) {
  const id = args[0];
  if (!id) die(`用法：mote ${pinned ? "pin" : "unpin"} <memo id>`);
  const cfg = await loadConfig();
  const { memo } = await json<{ memo: Memo }>(cfg, `/memos/${encodeURIComponent(id)}/pin`, {
    method: "PATCH",
    body: JSON.stringify({ pinned }),
  });
  console.log(`${pinned ? "已置顶" : "已取消置顶"} ${memo.id.slice(0, 8)}`);
}

async function archiveCmd(args: string[], archived: boolean) {
  const id = args[0];
  if (!id) die(`用法：mote ${archived ? "archive" : "unarchive"} <memo id>`);
  const cfg = await loadConfig();
  const { memo } = await json<{ memo: Memo }>(cfg, `/memos/${encodeURIComponent(id)}/archive`, {
    method: "PATCH",
    body: JSON.stringify({ archived }),
  });
  console.log(`${archived ? "已归档" : "已取消归档"} ${memo.id.slice(0, 8)}`);
}

async function rmCmd(args: string[]) {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { permanent: { type: "boolean" } },
  });
  const id = positionals[0];
  if (!id) die("用法：mote rm <memo id> [--permanent]");
  const cfg = await loadConfig();
  const suffix = values.permanent ? "?permanent=1" : "";
  await json(cfg, `/memos/${encodeURIComponent(id)}${suffix}`, { method: "DELETE" });
  console.log(`${values.permanent ? "已彻底删除" : "已移入回收站"} ${id.slice(0, 8)}`);
}

async function restoreCmd(args: string[]) {
  const id = args[0];
  if (!id) die("用法：mote restore <memo id>");
  const cfg = await loadConfig();
  const { memo } = await json<{ memo: Memo }>(cfg, `/memos/${encodeURIComponent(id)}/restore`, {
    method: "PATCH",
  });
  console.log(`已恢复 ${memo.id.slice(0, 8)}`);
}

async function viewsCmd() {
  const cfg = await loadConfig();
  const qs = new URLSearchParams({ tz: String(new Date().getTimezoneOffset()) });
  const r = await json<{ views: { id: string; name: string; count: number; sort: string }[] }>(cfg, `/views?${qs}`);
  if (!r.views.length) return console.log("还没有保存的视图");
  for (const v of r.views) console.log(`${dim(v.id)}  ${v.name}  ${dim(`${v.count} 条 · ${v.sort}`)}`);
}

async function tags() {
  const cfg = await loadConfig();
  const r = await json<{ tags: { tag: string; count: number }[] }>(cfg, "/tags");
  if (!r.tags.length) return console.log("还没有标签");
  for (const t of r.tags) console.log(`#${t.tag}  ${dim(String(t.count))}`);
}

async function exportCmd(args: string[]) {
  const { values } = parseArgs({
    args,
    options: {
      tag: { type: "string", short: "t" },
      view: { type: "string" },
      query: { type: "string", short: "q" },
      format: { type: "string", short: "f" },
      output: { type: "string", short: "o" },
    },
  });
  const cfg = await loadConfig();
  const format = values.format === "json" ? "json" : "md";
  const qs = new URLSearchParams({ format, tz: String(new Date().getTimezoneOffset()) });
  if (values.tag) qs.set("tag", values.tag.replace(/^#/, ""));
  if (values.view) qs.set("view", values.view);
  if (values.query) qs.set("q", values.query);
  const res = await api<Response>(cfg, `/export?${qs}`);
  const body = await res.text();
  if (values.output) {
    await writeFile(values.output, body);
    console.error(`已导出到 ${values.output}`);
  } else process.stdout.write(body);
}

async function whoami() {
  const cfg = await loadConfig();
  const { user } = await json<{ user: { email: string; name: string | null } }>(cfg, "/auth/me");
  console.log(`${user.name ? user.name + " " : ""}<${user.email}> @ ${cfg.host}`);
}

async function logout() {
  await rm(CONFIG_FILE, { force: true });
  console.log("已删除本地 Token。如需让它彻底失效，请在 设置 › API Token 中撤销。");
}

const [cmd, ...rest] = process.argv.slice(2);
const commands: Record<string, (args: string[]) => Promise<void>> = {
  login,
  add,
  get: getCmd,
  search,
  related: relatedCmd,
  pin: (args) => pin(args, true),
  unpin: (args) => pin(args, false),
  archive: (args) => archiveCmd(args, true),
  unarchive: (args) => archiveCmd(args, false),
  rm: rmCmd,
  restore: restoreCmd,
  tags,
  views: viewsCmd,
  export: exportCmd,
  whoami,
  logout,
};

if (!cmd || cmd === "help" || cmd === "--help" || cmd === "-h") console.log(HELP);
else if (cmd === "--version" || cmd === "-v")
  console.log(JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8")).version);
else if (!commands[cmd]) die(`未知命令 ${cmd}\n\n${HELP}`);
else
  commands[cmd](rest).catch((e) => die(e instanceof Error ? e.message : String(e)));
