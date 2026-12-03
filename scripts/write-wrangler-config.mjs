// 从 wrangler.jsonc.demo 生成本地 wrangler.jsonc。
//
//   npm run config:init                              # 已有文件则什么都不做
//   npm run config:init -- --force                   # 覆盖已有文件
//   MOTE_D1_DATABASE_ID=xxxx npm run config:init     # 同时写入真实 D1 id
//
// 平时用 `npm run provision`（会调用同样的生成逻辑，并在最后回写 id）就够了；
// 这个脚本用于不想连 Cloudflare 的场景，比如 CI 里只做构建。
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const configUrl = new URL("wrangler.jsonc", root);
const templateUrl = new URL("wrangler.jsonc.demo", root);
const DATABASE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const force = process.argv.includes("--force");
const databaseId = process.env.MOTE_D1_DATABASE_ID?.trim();

function fail(msg) {
  console.error(`\n✖ ${msg}\n`);
  process.exit(1);
}

if (databaseId && !DATABASE_ID_RE.test(databaseId)) {
  fail(`MOTE_D1_DATABASE_ID 不是合法的 D1 id：${databaseId}`);
}
if (!existsSync(templateUrl)) fail("找不到 wrangler.jsonc.demo 模板。");
if (existsSync(configUrl) && !force) {
  console.log("wrangler.jsonc 已存在，跳过。需要覆盖请加 --force。");
  process.exit(0);
}

let text = readFileSync(templateUrl, "utf8");
if (databaseId) {
  const re = /("database_id"\s*:\s*")([^"]*)(")/;
  if (!re.test(text)) fail("wrangler.jsonc.demo 里没有找到 database_id 字段。");
  text = text.replace(re, `$1${databaseId}$3`);
}
writeFileSync(configUrl, text);
console.log(`✔ 已从 wrangler.jsonc.demo 生成 wrangler.jsonc${databaseId ? `（database_id ${databaseId.slice(0, 8)}…）` : ""}`);
