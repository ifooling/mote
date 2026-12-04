// 部署前检查，由 `npm run deploy` 调用。目的：升级时不会让线上出问题。
// 1. wrangler.jsonc 里 D1 绑定必须有 database_name：仓库里不写 database_id，
//    部署时 wrangler 先按名字复用同名库（找不到才新建），真实 id 不会进版本库。
// 2. 线上不能有未应用的迁移：新代码默认表结构已是最新。
//    在 Workers Builds（一键部署 / Git 集成）里跳过这一项：那里的库可能是本次新建的，
//    迁移必然待应用，而 Worker 运行时会在首次请求时自己补齐。
// 设置 MOTE_SKIP_PREFLIGHT=1 可跳过全部检查（不建议）。
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

if (process.env.MOTE_SKIP_PREFLIGHT === "1") process.exit(0);

const configPath = new URL("../wrangler.jsonc", import.meta.url);
const config = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
const dbName = config.match(/"database_name"\s*:\s*"([^"]+)"/)?.[1];
const dbId = config.match(/^\s*"database_id"\s*:\s*"([^"]+)"/m)?.[1];

function fail(msg) {
  console.error(`\n✖ ${msg}\n`);
  process.exit(1);
}

if (!dbName) {
  fail(
    "wrangler.jsonc 里没有找到 d1_databases.database_name。\n" +
      "  仓库里没有这份文件时运行 `npm run provision` 生成（只写库名，不需要 id）。\n" +
      "  见 README「部署到 Cloudflare」。"
  );
}

if (dbId) {
  console.log(
    `提示：wrangler.jsonc 写了 database_id（${dbId.slice(0, 8)}…）。仓库里不需要它，` +
      "部署时按库名解析即可；本地部署被回写后可以用 `git checkout -- wrangler.jsonc` 撤销。"
  );
}

if (process.env.WORKERS_CI) {
  console.log(`✔ preflight: ${dbName} Workers Builds：跳过迁移检查，首次请求自动应用`);
  process.exit(0);
}

const localWrangler = fileURLToPath(new URL("../node_modules/wrangler/bin/wrangler.js", import.meta.url));
const wranglerArgs = ["d1", "migrations", "list", dbName, "--remote"];
const r = existsSync(localWrangler)
  ? spawnSync(process.execPath, [localWrangler, ...wranglerArgs], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    })
  : spawnSync("npx", ["wrangler", ...wranglerArgs], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      shell: process.platform === "win32",
    });
const out = `${r.stdout ?? ""}${r.stderr ?? ""}${r.error ? `\n${r.error.message}` : ""}`;
if (r.status !== 0) fail(`读取线上迁移状态失败（未登录或网络问题？）：\n${out.trim()}`);
if (!out.includes("No migrations to apply")) {
  fail(
    "线上数据库有未应用的迁移。部署前请先记录 Time Travel 书签，再应用迁移：\n" +
      `  npx wrangler d1 time-travel info ${dbName}\n` +
      "  npm run db:migrate:remote\n" +
      "  然后重新 npm run deploy。\n" +
      "  见 README「升级」。"
  );
}
console.log(`✔ preflight: ${dbName} 迁移已是最新`);
