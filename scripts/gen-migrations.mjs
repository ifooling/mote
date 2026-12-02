// 把 migrations/*.sql 打包成 worker/migrations.generated.ts，供运行时迁移使用。
// 生成的文件不入库；npm 生命周期（postinstall / predev / pretypecheck / predeploy）会自动跑。
// 这样上游新增迁移文件后，只要同步代码，运行时迁移清单就是最新的，不需要人工维护 import 列表。
import { readdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const dir = new URL("../migrations/", import.meta.url);
const names = readdirSync(dir)
  .filter((name) => name.endsWith(".sql"))
  .sort(); // 文件名前缀即顺序：0001、0002……

const entries = names.map((name) => ({
  name,
  // 去掉 BOM：Windows 上的编辑器可能加，D1 的 SQL 解析器会报错
  sql: readFileSync(new URL(name, dir), "utf8").replace(/^\uFEFF/, ""),
}));

const body = [
  "// 自动生成，勿手改；见 scripts/gen-migrations.mjs",
  "export interface Migration {",
  "  name: string;",
  "  sql: string;",
  "}",
  "",
  `export const MIGRATIONS: Migration[] = ${JSON.stringify(entries, null, 2)};`,
  "",
].join("\n");

writeFileSync(fileURLToPath(new URL("../worker/migrations.generated.ts", import.meta.url)), body);
console.log(`gen-migrations: ${names.length} 个迁移`);
