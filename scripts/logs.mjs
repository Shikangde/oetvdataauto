/**
 * 查看采集运行日志（sync_runs 表）。增量与全量都写在同一张表，一条命令看全。
 *
 * 用法：
 *   node scripts/logs.mjs                 # 最近 20 条
 *   node scripts/logs.mjs --limit 50
 *   node scripts/logs.mjs --job full      # 只看全量
 *   node scripts/logs.mjs --job incremental
 *
 * 凭证：LOG_TURSO_DB_URL / LOG_TURSO_DB_AUTH_TOKEN 优先，否则用 TURSO_DB_URL / TURSO_DB_AUTH_TOKEN。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { TursoClient } from './lib/turso.mjs';
import { readRuns } from './lib/runlog.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
  }
}

const argv = process.argv.slice(2);
function arg(name, fallback = null) {
  const i = argv.indexOf(`--${name}`);
  if (i === -1) return fallback;
  return argv[i + 1] ?? fallback;
}

const limit = Number(arg('limit', 20));
const job = arg('job', null);

const url = (process.env.LOG_TURSO_DB_URL || process.env.TURSO_DB_URL || '').trim();
const token = (process.env.LOG_TURSO_DB_AUTH_TOKEN || process.env.TURSO_DB_AUTH_TOKEN || '').trim();
if (!url || !token) {
  console.error('缺少日志库凭证（LOG_TURSO_DB_URL / TURSO_DB_URL）');
  process.exit(1);
}

const client = new TursoClient({ url, authToken: token });

const rows = await readRuns(client, { limit, job });

if (rows.length === 0) {
  console.log('sync_runs 表暂无记录（还没跑过带凭证的采集）');
  process.exit(0);
}

const pad = (s, n) => {
  const str = String(s ?? '-');
  // 中文按 2 宽度估算，尽量对齐
  const w = [...str].reduce((a, c) => a + (c.charCodeAt(0) > 127 ? 2 : 1), 0);
  return str + ' '.repeat(Math.max(0, n - w));
};

console.log(
  pad('时间', 20) + pad('任务', 12) + pad('模式', 12) + pad('触发', 20) +
  pad('记录', 7) + pad('页', 10) + pad('失败', 6) + pad('推送', 7) + pad('状态', 9) + '耗时'
);
console.log('-'.repeat(110));
for (const r of rows) {
  const t = String(r.finished_at || '').replace('T', ' ').slice(0, 19);
  const dur = r.duration_ms ? `${(Number(r.duration_ms) / 1000).toFixed(0)}s` : '-';
  console.log(
    pad(t, 20) + pad(r.job, 12) + pad(r.mode, 12) + pad(r.trigger, 20) +
    pad(r.records, 7) + pad(`${r.pages_ok ?? '-'}/${r.pages_total ?? '-'}`, 10) +
    pad(r.failures, 6) + pad(r.pushed, 7) + pad(r.status, 9) + dur
  );
  if (r.message) console.log(`  ↳ ${String(r.message).slice(0, 200)}`);
}
console.log(`\n共 ${rows.length} 条${job ? `（job=${job}）` : ''}；按时间倒序。`);
