// 部署前检查，由 `npm run deploy` 调用。目的：升级时不会让线上出问题。
// 1. wrangler.jsonc 必须写了 database_id：没写的话 wrangler 会新建一个空库，线上数据看起来「消失」。
// 2. 线上不能有未应用的迁移：新代码默认表结构已是最新。
//    在 Workers Builds（一键部署 / Git 集成）里跳过这一项：那里的 D1 是本次新建的，
//    迁移必然待应用，而 Worker 运行时会在首次请求时自己补齐。
// 设置 MOTE_SKIP_PREFLIGHT=1 可跳过全部检查（不建议）。
import { existsSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";

if (process.env.MOTE_SKIP_PREFLIGHT === "1") process.exit(0);

const configPath = new URL("../wrangler.jsonc", import.meta.url);
const config = existsSync(configPath) ? readFileSync(configPath, "utf8") : "";
const dbName = config.match(/"database_name"\s*:\s*"([^"]+)"/)?.[1];
const dbId = config.match(/^\s*"database_id"\s*:\s*"([0-9a-f-]{36})"/m)?.[1];
const PLACEHOLDER_ID = "00000000-0000-0000-0000-000000000000";

function fail(msg) {
  console.error(`\n✖ ${msg}\n`);
  process.exit(1);
}

if (!dbName) fail("wrangler.jsonc 里没有找到 d1_databases.database_name。\n  仓库里没有这份文件：运行 `npm run provision` 生成配置并创建资源。");
if (!dbId || dbId === PLACEHOLDER_ID) {
  fail(
    (dbId
      ? "wrangler.jsonc 的 database_id 还是占位值。\n"
      : "wrangler.jsonc 的 D1 配置缺少 database_id。\n") +
      "  本地开发和 CI 可以用占位值，部署前必须换成真实 id。\n" +
      "  一条命令：`npm run provision`（创建 D1 / R2 / Vectorize，并把 id 回写到 wrangler.jsonc）。\n" +
      "  只填 id：运行 `npx wrangler d1 info " + dbName + "` 取回后写进 wrangler.jsonc。\n" +
      "  见 README「部署到 Cloudflare」手动部署一节。"
  );
}

if (process.env.WORKERS_CI) {
  console.log(`✔ preflight: ${dbName} (${dbId.slice(0, 8)}…) Workers Builds：跳过迁移检查，首次请求自动应用`);
  process.exit(0);
}

const r = spawnSync("npx", ["wrangler", "d1", "migrations", "list", dbName, "--remote"], {
  encoding: "utf8",
  stdio: ["ignore", "pipe", "pipe"],
});
const out = `${r.stdout}${r.stderr}`;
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
console.log(`✔ preflight: ${dbName} (${dbId.slice(0, 8)}…) 迁移已是最新`);
