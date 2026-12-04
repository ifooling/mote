// 按 wrangler.jsonc 里的资源名创建 mote 需要的 Cloudflare 资源。
//
//   npm run provision               # 创建/核对 D1、R2、Vectorize
//   npm run provision -- --dry-run  # 只读检查，打印将要做什么，不写任何东西
//
// `wrangler deploy` 本身就能按名字自动开通 D1 / R2，这里主要补它覆盖不到的 Vectorize
// 索引（含 userId metadata 索引），顺带核对前两者；所以配置文件里不需要任何 id。
// 幂等：已存在的资源跳过；只读命令照常执行，写命令在 --dry-run 下不执行。
// 资源名一律从 wrangler.jsonc 读取，改名字只需要改配置。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = new URL("../", import.meta.url);
const configUrl = new URL("wrangler.jsonc", root);
const templateUrl = new URL("wrangler.jsonc.demo", root);
// Vectorize 的维度与指标建好后不能改；bge-m3 输出 1024 维，代码按 cosine 当相似度用
const VECTOR_DIMENSIONS = 1024;
const VECTOR_METRIC = "cosine";
const VECTOR_METADATA_PROPERTY = "userId";

const dryRun = process.argv.includes("--dry-run");

function log(msg) {
  console.log(msg);
}

function fail(msg) {
  console.error(`\n✖ ${msg}\n`);
  process.exit(1);
}

if (!existsSync(configUrl)) {
  if (!existsSync(templateUrl)) fail("找不到 wrangler.jsonc，也找不到 wrangler.jsonc.demo 模板。");
  log("＋ 从 wrangler.jsonc.demo 生成 wrangler.jsonc");
  if (!dryRun) writeFileSync(configUrl, readFileSync(templateUrl));
}

function parseJsonc(text) {
  let out = "";
  let inStr = false;
  let esc = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const next = text[i + 1];
    if (inStr) {
      out += ch;
      if (esc) esc = false;
      else if (ch === "\\") esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') {
      inStr = true;
      out += ch;
      continue;
    }
    if (ch === "/" && next === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      out += "\n";
      continue;
    }
    if (ch === "/" && next === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 1;
      continue;
    }
    out += ch;
  }
  return JSON.parse(out.replace(/,\s*([}\]])/g, "$1"));
}

const configText = existsSync(configUrl) ? readFileSync(configUrl, "utf8") : readFileSync(templateUrl, "utf8");
const config = parseJsonc(configText);
const workerName = config?.name;
const databaseName = config?.d1_databases?.[0]?.database_name;
const bucketName = config?.r2_buckets?.[0]?.bucket_name;
const vectorIndexName = config?.vectorize?.[0]?.index_name;

if (!databaseName) fail("wrangler.jsonc 里没有找到 d1_databases.database_name。");

/** 从混着日志的 stdout 里取 JSON */
function parseJson(out) {
  const start = out.search(/[[{]/);
  if (start < 0) return null;
  try {
    return JSON.parse(out.slice(start));
  } catch {
    return null;
  }
}

const localWrangler = fileURLToPath(new URL("node_modules/wrangler/bin/wrangler.js", root));

/**
 * 跑一条 wrangler 命令。mutating 为真时在 --dry-run 下跳过。
 * 返回 { ok, data, out }；out 是 stdout+stderr，便于失败时打印原文。
 */
function wrangler(args, { json = false, mutating = false } = {}) {
  if (mutating && dryRun) {
    log(`  [dry-run] npx wrangler ${args.join(" ")}`);
    return { ok: true, skipped: true, data: null, out: "" };
  }
  const r = existsSync(localWrangler)
    ? spawnSync(process.execPath, [localWrangler, ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
      })
    : spawnSync("npx", ["wrangler", ...args], {
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        shell: process.platform === "win32",
      });
  const stdout = r.stdout ?? "";
  const out = `${stdout}${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}`;
  if (r.status !== 0) return { ok: false, data: null, out };
  return { ok: true, data: json ? parseJson(stdout) : null, out };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ── D1：mote 的主数据库，部署必须先有它，否则 wrangler 会新建一个空库 ──────────
function ensureD1() {
  const list = wrangler(["d1", "list", "--json"], { json: true });
  if (!list.ok) fail(`读取 D1 列表失败（未登录或网络问题？）：\n${list.out.trim()}`);
  if (!list.data) fail(`D1 列表返回了无法解析的内容：\n${list.out.trim().slice(0, 500)}`);

  const found = list.data.find((db) => db.name === databaseName);
  if (found) {
    log(`✔ D1 ${databaseName} 已存在 (${found.uuid.slice(0, 8)}…)`);
    return;
  }

  log(`＋ 创建 D1 ${databaseName}`);
  const created = wrangler(["d1", "create", databaseName], { mutating: true });
  if (created.skipped) return;
  if (!created.ok) fail(`创建 D1 失败：\n${created.out.trim()}`);

  const again = wrangler(["d1", "list", "--json"], { json: true });
  const id = (again.data ?? []).find((db) => db.name === databaseName)?.uuid;
  if (!id) fail(`D1 ${databaseName} 创建后没查到 id，请到控制台确认。`);
  log(`✔ D1 ${databaseName} 已创建 (${id.slice(0, 8)}…)`);
}

// ── R2：附件桶。可选，不建则只记录附件描述 ─────────────────────────────────
function ensureR2() {
  if (!bucketName) return;
  const list = wrangler(["r2", "bucket", "list"]);
  if (!list.ok) fail(`读取 R2 桶列表失败：\n${list.out.trim()}`);
  const re = new RegExp(`name:\\s+${escapeRegExp(bucketName)}(\\s|$)`);
  if (re.test(list.out)) {
    log(`✔ R2 ${bucketName} 已存在`);
    return;
  }
  log(`＋ 创建 R2 ${bucketName}`);
  const created = wrangler(["r2", "bucket", "create", bucketName], { mutating: true });
  if (created.skipped) return;
  if (!created.ok) fail(`创建 R2 桶失败：\n${created.out.trim()}`);
  log(`✔ R2 ${bucketName} 已创建`);
}

// ── Vectorize：语义索引 + userId 过滤索引 ──────────────────────────────────
function ensureVectorize() {
  if (!vectorIndexName) return;
  const list = wrangler(["vectorize", "list", "--json"], { json: true });
  if (!list.ok) fail(`读取 Vectorize 列表失败：\n${list.out.trim()}`);

  const index = (list.data ?? []).find((item) => (item.name ?? item.index_name) === vectorIndexName);
  let created = false;
  if (index) {
    const dimensions = index.config?.dimensions;
    const metric = index.config?.metric;
    if (dimensions !== undefined && (dimensions !== VECTOR_DIMENSIONS || metric !== VECTOR_METRIC)) {
      fail(
        `Vectorize 索引 ${vectorIndexName} 的配置是 ${dimensions} 维 / ${metric}，` +
          `需要 ${VECTOR_DIMENSIONS} 维 / ${VECTOR_METRIC}。\n` +
          "  维度与指标建好后不能改，只能删掉索引重建（会重算全部向量）。"
      );
    }
    log(`✔ Vectorize ${vectorIndexName} 已存在`);
  } else {
    log(`＋ 创建 Vectorize ${vectorIndexName}（${VECTOR_DIMENSIONS} 维 / ${VECTOR_METRIC}）`);
    const r = wrangler(
      ["vectorize", "create", vectorIndexName, `--dimensions=${VECTOR_DIMENSIONS}`, `--metric=${VECTOR_METRIC}`],
      { mutating: true }
    );
    if (r.skipped) return;
    if (!r.ok) fail(`创建 Vectorize 索引失败：\n${r.out.trim()}`);
    created = true;
  }

  // 检索按 metadata.userId 过滤，缺这个索引会让过滤退化成全表扫描
  const meta = wrangler(["vectorize", "list-metadata-index", vectorIndexName, "--json"], { json: true });
  if (!meta.ok) {
    log(`  提示：读取 metadata 索引失败，可手动执行：`);
    log(`    npx wrangler vectorize create-metadata-index ${vectorIndexName} --propertyName=${VECTOR_METADATA_PROPERTY} --type=string`);
    return;
  }
  const hasProperty = (meta.data ?? []).some(
    (item) => (item.propertyName ?? item.property_name) === VECTOR_METADATA_PROPERTY
  );
  if (hasProperty) {
    log(`✔ Vectorize metadata 索引 ${VECTOR_METADATA_PROPERTY} 已存在`);
    return;
  }
  log(`＋ 创建 Vectorize metadata 索引 ${VECTOR_METADATA_PROPERTY}`);
  let r;
  const maxTries = created && !dryRun ? 3 : 1;
  for (let attempt = 1; attempt <= maxTries; attempt++) {
    r = wrangler(
      [
        "vectorize",
        "create-metadata-index",
        vectorIndexName,
        `--propertyName=${VECTOR_METADATA_PROPERTY}`,
        "--type=string",
      ],
      { mutating: true }
    );
    if (r.skipped || r.ok) break;
    if (attempt < maxTries) {
      log(`  索引刚创建，等待 2 秒后重试 metadata 索引（第 ${attempt + 1}/${maxTries} 次）…`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000);
    }
  }
  if (r.skipped) return;
  if (!r.ok) fail(`创建 metadata 索引失败：\n${r.out.trim()}`);
  log(`✔ Vectorize metadata 索引 ${VECTOR_METADATA_PROPERTY} 已创建`);
}

// ── 主流程 ────────────────────────────────────────────────────────────────

log(`mote 资源核对${dryRun ? "（--dry-run，不会写入）" : ""}：Worker ${workerName ?? "?"}`);
ensureD1();
ensureR2();
ensureVectorize();

log("\n下一步：");
log("  1. 配置 secret（缺了部署也起不来）：");
log("       openssl rand -base64 32 | npx wrangler secret put ENCRYPTION_KEY");
log("       npx wrangler secret put SETUP_TOKEN   # 可选，防止别人抢先注册管理员");
log("  2. 部署：npm run deploy   # D1 / R2 按库名自动绑定，不需要任何 id");
