/**
 * 运行日志落库：把一次采集运行的摘要写入 sync_runs 表。
 *
 * 为什么放数据库而不是各仓库的 Actions 日志：
 *  - 两个仓库（或同仓两个 workflow）的 Actions 日志彼此独立，没法在一个地方看全；
 *  - sync_runs 是普通表，谁能拿到同一套 TURSO_DB_URL / TOKEN 谁就能写、就能读。
 *
 * 凭证来源：
 *  - 优先 LOG_TURSO_DB_URL / LOG_TURSO_DB_AUTH_TOKEN（想把日志放独立库时只配这两个）；
 *  - 否则回落到影片库的 TURSO_DB_URL / TURSO_DB_AUTH_TOKEN（同库不同表，零额外成本）。
 *
 * 日志写入失败不影响主任务，只打警告。
 */

const COLUMNS = [
  'run_id', 'job', 'mode', 'trigger', 'repo', 'actor',
  'started_at', 'finished_at', 'duration_ms',
  'records', 'pages_ok', 'pages_total', 'failures',
  'upload_mode', 'pushed', 'upload_failures',
  'status', 'exit_code', 'sources_json', 'message',
];

function pick(v) {
  if (v === undefined || v === null) return null;
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

/**
 * 写入一条运行日志。
 * @param {import('./turso.mjs').TursoClient} client
 * @param {object} entry 见 COLUMNS，缺失字段自动补 null
 * @returns {Promise<boolean>} 是否写入成功
 */
export async function recordRun(client, entry) {
  // finished_at 允许留空，交给 SQL 的 datetime('now') 兜底
  const sql =
    `INSERT INTO sync_runs (${COLUMNS.join(', ')}) VALUES (` +
    COLUMNS.map((c) => (c === 'finished_at' ? "COALESCE(?, datetime('now'))" : '?')).join(', ') +
    ')';

  const args = COLUMNS.map((c) => {
    if (c === 'finished_at') return entry.finished_at ? pick(entry.finished_at) : null;
    return pick(entry[c]);
  });

  await client.batch([{ sql, args }]);
  return true;
}

/** 读取最近的运行日志，供命令行查看。 */
export async function readRuns(client, { limit = 20, job = null } = {}) {
  const n = Math.max(1, Math.min(200, Number(limit) || 20));
  if (job) {
    return client.query(
      `SELECT id, run_id, job, mode, trigger, repo, actor, started_at, finished_at, duration_ms,
              records, pages_ok, pages_total, failures, upload_mode, pushed, upload_failures,
              status, exit_code, message
         FROM sync_runs WHERE job = ? ORDER BY id DESC LIMIT ${n}`,
      [job]
    );
  }
  return client.query(
    `SELECT id, run_id, job, mode, trigger, repo, actor, started_at, finished_at, duration_ms,
            records, pages_ok, pages_total, failures, upload_mode, pushed, upload_failures,
            status, exit_code, message
       FROM sync_runs ORDER BY id DESC LIMIT ${n}`
  );
}
