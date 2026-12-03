// 运行时迁移：Worker 第一次收到请求（或定时任务触发）时，把 migrations/*.sql 里还没记录在
// `d1_migrations` 的文件依次应用，然后才进入路由。
//
// 目的：升级只需要「同步上游代码 + 部署」，不用在构建或发布流程里跑 `wrangler d1 migrations apply`。
//
// 记录表直接沿用 wrangler 自己的 `d1_migrations`（schema 与 wrangler 完全一致），所以：
//   - 之前手动跑过 `npm run db:migrate:remote` 的安装，不会重复执行；
//   - 运行时已经应用过的迁移，`npx wrangler d1 migrations list mote-db --remote` 也会显示为已应用。
//
// 失败策略：迁移出错时本次请求返回 500（不带着旧表结构继续跑），并清掉缓存，下一次请求重试。
import type { Env } from "./env";
import { MIGRATIONS } from "./migrations.generated";
import { ensureTagAncestors } from "./tag-ancestors";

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

/**
 * 把迁移文件切成单条语句。
 *
 * 不能直接把整份 SQL 交给 `DB.exec()`：它按行切分脚本，`CREATE TABLE` 这类跨行语句会被拆断，
 * 线上表现为 `D1_EXEC_ERROR: ... incomplete input`（Worker 1101）。切分时跳过注释、
 * 字符串与带引号的标识符里的分号，并兼顾 `CREATE TRIGGER ... BEGIN ... END;` 的语句体。
 */
function splitStatements(sql: string): string[] {
  const statements: string[] = [];
  let current = "";
  let i = 0;

  const flush = () => {
    const statement = current.trim();
    if (statement) statements.push(statement);
    current = "";
  };

  while (i < sql.length) {
    const ch = sql[i];

    // 行注释：丢到行尾（补一个换行，免得前后两个 token 粘在一起）
    if (ch === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i += 1;
      current += "\n";
      continue;
    }

    // 块注释
    if (ch === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 2;
      current += " ";
      continue;
    }

    // 字符串 / 带引号的标识符：整段保留（'' 与 "" 是转义）
    if (ch === "'" || ch === '"' || ch === "`" || ch === "[") {
      const close = ch === "[" ? "]" : ch;
      current += ch;
      i += 1;
      while (i < sql.length) {
        const c = sql[i];
        current += c;
        i += 1;
        if (c !== close) continue;
        if (close !== "]" && sql[i] === close) {
          current += sql[i];
          i += 1;
          continue;
        }
        break;
      }
      continue;
    }

    if (ch === ";") {
      // CREATE TRIGGER 的 BEGIN … END 体内有分号，只有结尾的 END; 才算语句结束
      const inTriggerBody =
        /^\s*CREATE\s+(?:TEMP\s+|TEMPORARY\s+)?TRIGGER\b/i.test(current) && !/\bEND\s*$/i.test(current);
      if (inTriggerBody) {
        current += ch;
        i += 1;
        continue;
      }
      flush();
      i += 1;
      continue;
    }

    current += ch;
    i += 1;
  }

  flush();
  return statements;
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
    // 全新数据库（比如 fork 到自己的账号后第一次部署）没有记录表，建一个再读。
    // 同样避开 exec()：多行 DDL 会被它按行拆断。
    await DB.prepare(CREATE_MIGRATIONS_TABLE).run();
    applied = await listApplied(env);
  }

  // 历史标签补祖先：表结构已就绪（memo_tags 从第一版就有）。失败不阻断请求，
  // 新写入的数据已自带祖先；memo 级缓存会在下一次冷启动重试。
  const backfill = () =>
    ensureTagAncestors(DB).catch((e) => console.error("tag ancestor backfill failed", e));

  const pending = MIGRATIONS.filter((migration) => !applied.has(migration.name));
  if (pending.length === 0) {
    await backfill();
    return;
  }

  for (const migration of pending) {
    try {
      // 逐条 prepare 后用 batch 提交：exec() 处理不了多行 SQL，而 batch 同时保证整份迁移
      // 在一个事务里执行（失败会整份回滚，不会留下半套表结构）
      const statements = splitStatements(migration.sql);
      if (statements.length > 0) {
        await DB.batch(statements.map((statement) => DB.prepare(statement)));
      }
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

  await backfill();
}
