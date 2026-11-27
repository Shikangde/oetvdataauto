/**
 * 免 CLI 初始化 Turso 影片库：直连 HTTP pipeline 执行 db/schema.sql 并校验表结构。
 *
 * 凭证来源（优先级）：环境变量 > 仓库根 .env 文件。
 *   TURSO_DB_URL=https://<db>-<org>.turso.io
 *   TURSO_DB_AUTH_TOKEN=<token>
 *
 * 用法：
 *   node scripts/init-turso.mjs
 *
 * 只建表 / 索引，不采集、不写入影片数据。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 极简 .env 解析（不覆盖已存在的环境变量）
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const url = (process.env.TURSO_DB_URL || '').trim().replace(/\/+$/, '').replace(/^libsql:/, 'https:');
const token = (process.env.TURSO_DB_AUTH_TOKEN || '').trim();

if (!url || !token) {
  console.error('缺少 TURSO_DB_URL / TURSO_DB_AUTH_TOKEN（环境变量或 .env）');
  process.exit(1);
}

function splitSql(sql) {
  return sql
    .split('\n')
    .map((l) => l.replace(/--.*$/, '').trim())
    .filter(Boolean)
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}

async function pipeline(requests) {
  const stmts = requests.map((r) => (typeof r === 'string' ? { sql: r } : r));
  const res = await fetch(`${url}/v2/pipeline`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      requests: stmts.map((s) => ({ type: 'execute', stmt: { sql: s.sql, ...(s.args ? { args: s.args } : {}) } })),
    }),
  });
  const text = await res.text();
  let json;
  try { json = JSON.parse(text); } catch { json = { raw: text }; }
  if (!res.ok) throw new Error(`Turso HTTP ${res.status}: ${text.slice(0, 200)}`);
  return json.results ?? [];
}

async function main() {
  const schema = fs.readFileSync(path.join(root, 'db', 'schema.sql'), 'utf8');
  const stmts = splitSql(schema);
  console.log(`[init] 地址: ${url}`);
  console.log(`[init] 待执行 ${stmts.length} 条建表 / 索引语句`);

  await pipeline(stmts);
  console.log('[init] schema 执行完成');

  const [verify] = await pipeline([
    { sql: "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name" },
  ]);
  const rows = verify?.response?.result?.rows ?? [];
  const tables = rows.map((r) => (typeof r[0] === 'object' && r[0] ? r[0].value : r[0]));
  console.log('[init] 当前表:', tables.join(', ') || '(空)');

  for (const need of ['vod_items', 'vod_item_sources', 'sync_runs']) {
    if (!tables.includes(need)) throw new Error(`缺少表 ${need}`);
  }
  console.log('[init] 校验通过：vod_items / vod_item_sources / sync_runs 已就绪');
}

main().catch((err) => {
  console.error('[init] 失败:', err instanceof Error ? err.message : err);
  process.exit(2);
});
