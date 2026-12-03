// 一键创建 mote 需要的 Cloudflare 绑定资源，并把真实的 D1 id 回写到 wrangler.jsonc。
//
//   npm run provision               # 创建/核对 D1、R2、Vectorize，回写 database_id
//   npm run provision -- --dry-run  # 只读检查，打印将要做什么，不写任何东西
//
// 幂等：已存在的资源跳过；只读命令照常执行，写命令在 --dry-run 下不执行。
// 资源名一律从 wrangler.jsonc 读取，改名字只需要改配置。
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

const root = new URL("../", import.meta.url);
const configUrl = new URL("wrangler.jsonc", root);
const templateUrl = new URL("wrangler.jsonc.demo", root);
const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";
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

const configText = existsSync(configUrl) ? readFileSync(configUrl, "utf8") : readFileSync(templateUrl, "utf8");
const field = (key) => configText.match(new RegExp(`"${key}"\\s*:\\s*"([^"]+)"`))?.[1];
const workerName = field("name");
const databaseName = field("database_name");
const bucketName = field("bucket_name");
const vectorIndexName = field("index_name");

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

/**
 * 跑一条 wrangler 命令。mutating 为真时在 --dry-run 下跳过。
 * 返回 { ok, data, out }；out 是 stdout+stderr，便于失败时打印原文。
 */
function wrangler(args, { json = false, mutating = false } = {}) {
  if (mutating && dryRun) {
    log(`  [dry-run] npx wrangler ${args.join(" ")}`);
    return { ok: true, skipped: true, data: null, out: "" };
  }
  const r = spawnSync("npx", ["wrangler", ...args], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stdout = r.stdout ?? "";
  const out = `${stdout}${r.stderr ?? ""}`;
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
    return found.uuid;
  }

  log(`＋ 创建 D1 ${databaseName}`);
  const created = wrangler(["d1", "create", databaseName], { mutating: true });
  if (created.skipped) return null;
  if (!created.ok) fail(`创建 D1 失败：\n${created.out.trim()}`);

  const again = wrangler(["d1", "list", "--json"], { json: true });
  const id = (again.data ?? []).find((db) => db.name === databaseName)?.uuid;
  if (!id) fail(`D1 ${databaseName} 创建后没查到 id，请到控制台确认。`);
  log(`✔ D1 ${databaseName} 已创建 (${id.slice(0, 8)}…)`);
  return id;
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
  if (created && !dryRun) {
    // 索引刚创建时 metadata 接口偶尔还读不到，等一下再建不影响后续
    log(`  提示：索引刚创建，metadata 索引可能需要稍后重跑一次 npm run provision`);
  }
  log(`＋ 创建 Vectorize metadata 索引 ${VECTOR_METADATA_PROPERTY}`);
  const r = wrangler(
    [
      "vectorize",
      "create-metadata-index",
      vectorIndexName,
      `--propertyName=${VECTOR_METADATA_PROPERTY}`,
      "--type=string",
    ],
    { mutating: true }
  );
  if (r.skipped) return;
  if (!r.ok) fail(`创建 metadata 索引失败：\n${r.out.trim()}`);
  log(`✔ Vectorize metadata 索引 ${VECTOR_METADATA_PROPERTY} 已创建`);
}

// ── 把真实 id 写回配置 ────────────────────────────────────────────────────
function writeDatabaseId(id) {
  if (!id) return;
  const text = readFileSync(configUrl, "utf8");
  const re = /("database_id"\s*:\s*")([^"]*)(")/;
  const match = text.match(re);
  if (!match) fail("wrangler.jsonc 里没有找到 database_id 字段。");
  if (match[2] === id) {
    log(`✔ database_id 已是 ${id.slice(0, 8)}…，无需改动`);
    return;
  }
  if (dryRun) {
    log(`  [dry-run] 将把 database_id 写成 ${id}`);
    return;
  }
  writeFileSync(configUrl, text.replace(re, `$1${id}$3`));
  log(`✔ 已把 database_id 写入 wrangler.jsonc`);
}

log(`mote 资源核对${dryRun ? "（--dry-run，不会写入）" : ""}：Worker ${workerName ?? "?"}`);
const databaseId = ensureD1();
ensureR2();
ensureVectorize();
writeDatabaseId(databaseId);

log("\n下一步：");
log("  1. 配置 secret（缺了部署也起不来）：");
log("       openssl rand -base64 32 | npx wrangler secret put ENCRYPTION_KEY");
log("       npx wrangler secret put SETUP_TOKEN   # 可选，防止别人抢先注册管理员");
log("  2. 应用迁移：npm run db:migrate:remote");
log("  3. 部署：npm run deploy");
if (databaseId === null) log("\n（--dry-run 里没有创建 D1，所以 database_id 未改动）");
if (databaseId && databaseId !== PLACEHOLDER_ID) {
  log("\n注意：wrangler.jsonc 现在带着真实 id，提交前确认这是你想公开的内容。");
}
