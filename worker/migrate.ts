// 运行时迁移：Worker 第一次收到请求（或定时任务触发）时，把 migrations/*.sql 里还没记录在
// `d1_migrations` 的文件依次应用，然后才进入路由。
//
// 目的：升级只需要「同步上游代码 + 部署」，不用在构建或发布流程里跑 `wrangler d1 migrations apply`。
//
// 记录表直接沿用 wrangler 自己的 `d1_migrations`（schema 与 wrangler 完全一致），所以：
//   - 之前手动跑过 `npm run db:migrate:remote` 的安装，不会重复执行；
//   - 运行时已经应用过的迁移，`npx wrangler d1 migrations list yaf-db --remote` 也会显示为已应用。
//
// 失败策略：迁移出错时本次请求返回 500（不带着旧表结构继续跑），并清掉缓存，下一次请求重试。
import type { Env } from "./env";
import { MIGRATIONS } from "./migrations.generated";

// wrangler 的迁移记录表；只在缺失时创建（正常安装里它已存在）
const CREATE_MIGRATIONS_TABLE = `CREATE TABLE IF NOT EXISTS "d1_migrations"(
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    name TEXT UNIQUE,
    applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL
  )`;

let ready: Promise<void> | null = null;

/** 每个 isolate 只跑一次；成功后常驻，失败则下次请求重试 */
export function ensureSchema(env: Env): Promise<void> {
  if (!ready) {
    ready = migrate(env).catch((err) => {
      ready = null;
      throw err;
    });
  }
  return ready;
}

async function listApplied(env: Env): Promise<Set<string>> {
  const { results } = await env.DB.prepare("SELECT name FROM d1_migrations").all<{ name: string }>();
  return new Set(results.map((row) => row.name));
}

async function migrate(env: Env): Promise<void> {
  const { DB } = env;

  let applied: Set<string>;
  try {
    applied = await listApplied(env);
  } catch {
    // 全新数据库（比如 fork 到自己的账号后第一次部署）没有记录表，建一个再读
    await DB.exec(CREATE_MIGRATIONS_TABLE);
    applied = await listApplied(env);
  }

  const pending = MIGRATIONS.filter((migration) => !applied.has(migration.name));
  if (pending.length === 0) return;

  for (const migration of pending) {
    try {
      // 用 exec 而不是逐条 prepare：整份文件一次提交，FTS5、多语句、触发器都能处理
      await DB.exec(migration.sql);
    } catch (err) {
      // 多个 isolate 同时冷启动时可能重复执行；若别的实例已经记录成功，就跳过
      const done = await DB.prepare("SELECT 1 AS ok FROM d1_migrations WHERE name = ?")
        .bind(migration.name)
        .first();
      if (done) continue;
      throw new Error(`迁移 ${migration.name} 执行失败：${(err as Error).message}`);
    }
    await DB.prepare("INSERT OR IGNORE INTO d1_migrations (name) VALUES (?)").bind(migration.name).run();
    console.log(`[migrate] applied ${migration.name}`);
  }
}
