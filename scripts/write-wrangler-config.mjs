// 从 wrangler.jsonc.demo 生成本地 wrangler.jsonc。
//
//   npm run config:init             # 已有文件则什么都不做
//   npm run config:init -- --force  # 覆盖已有文件
//
// 配置里只写资源名、不写资源 id，所以生成出来不需要填任何东西，clone 下来就能部署。
// 平时用 `npm run provision` 就够（同样会生成配置，并顺手核对 Cloudflare 资源）；
// 这个脚本用于不想连 Cloudflare 的场景，比如 CI 里只做构建。
import { existsSync, readFileSync, writeFileSync } from "node:fs";

const root = new URL("../", import.meta.url);
const configUrl = new URL("wrangler.jsonc", root);
const templateUrl = new URL("wrangler.jsonc.demo", root);

const force = process.argv.includes("--force");

function fail(msg) {
  console.error(`\n✖ ${msg}\n`);
  process.exit(1);
}

if (!existsSync(templateUrl)) fail("找不到 wrangler.jsonc.demo 模板。");
if (existsSync(configUrl) && !force) {
  console.log("wrangler.jsonc 已存在，跳过。需要覆盖请加 --force。");
  process.exit(0);
}

writeFileSync(configUrl, readFileSync(templateUrl));
console.log("✔ 已从 wrangler.jsonc.demo 生成 wrangler.jsonc");
