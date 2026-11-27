/**
 * 采集主脚本（方案 B：主表 vod_items + 源映射 vod_item_sources，按规范化片名归并）：
 * - full       ：分页遍历全部页（断点续爬 + 跨页去重，upsert 冲突即更新）
 * - incremental：自动探测接口正序/倒序，从最新端扫到上次已采条目即停，双表 upsert 写入并刷新剧集进度
 * - 上传通道：none 只出产物 / worker 推送 Worker 导入接口 / d1-rest 直连 D1 REST / turso 直连 Turso
 *
 * 运行：
 *   node scripts/fetch.mjs
 *   MODE=incremental LATEST_PAGES=5 node scripts/fetch.mjs
 *   PAGE_LIMIT=2 node scripts/fetch.mjs   # 调试：只抓前 2 页
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mapVod, isAdult, sqlValue } from './lib/parse.mjs';
import { compareOrder, evalStop } from './lib/order.mjs';
import { D1RestClient, syncRecords as syncD1Records } from './lib/d1-rest.mjs';
import { TursoClient, syncRecords as syncTursoRecords } from './lib/turso.mjs';
import { recordRun } from './lib/runlog.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

// 本地便利：加载仓库根 .env（不覆盖已存在的环境变量；CI 由 Secrets 注入）
const envFile = path.join(root, '.env');
if (fs.existsSync(envFile)) {
  for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
    const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
    if (m && process.env[m[1]] === undefined) {
      process.env[m[1]] = m[2].replace(/^["']|["']$/g, '');
    }
  }
}

const cfgFile = fs.existsSync(path.join(root, 'config.json')) ? 'config.json' : 'config.example.json';
const cfg = JSON.parse(fs.readFileSync(path.join(root, cfgFile), 'utf8'));

// 采集来源：优先 cfg.sources 数组；兼容旧的单 cfg.source。
// 环境变量 SOURCE_KEY / SOURCE_NAME / SOURCE_BASE_URL 覆盖第一个源（兼容既有用法）。
function resolveSources() {
  const rawArr = Array.isArray(cfg.sources) && cfg.sources.length
    ? cfg.sources
    : (cfg.source ? [cfg.source] : []);
  return rawArr
    .map((s, i) => ({
      key: (i === 0 ? process.env.SOURCE_KEY : undefined) || s.key || `src${i + 1}`,
      name: (i === 0 ? process.env.SOURCE_NAME : undefined) || s.name || s.key || `来源${i + 1}`,
      baseUrl: ((i === 0 ? process.env.SOURCE_BASE_URL : undefined) || s.baseUrl || '').replace(/\/+$/, ''),
    }))
    .filter((s) => s.baseUrl);
}
const sources = resolveSources();
if (sources.length === 0) {
  console.error('[abort] 未配置任何采集来源（config.sources 或 config.source）');
  process.exit(1);
}

const fetchCfg = cfg.fetch;
const mode = (process.env.MODE || fetchCfg.mode || 'full').toLowerCase();
const latestPages = Number(process.env.LATEST_PAGES || fetchCfg.incremental?.latestPages || 5);
const outDir = path.join(root, cfg.output.dir);
fs.mkdirSync(outDir, { recursive: true });

// 分类过滤：白名单为空表示不限；命中黑名单一律剔除
const includeCats = fetchCfg.includeCategories || [];
const excludeCats = fetchCfg.excludeCategories || [];
function matchCategory(typeName) {
  const t = String(typeName || '');
  if (includeCats.length && !includeCats.includes(t)) return false;
  if (excludeCats.includes(t)) return false;
  return true;
}

// 上次运行状态（用于本次对比，避免重复统计）
const statePath = path.join(outDir, cfg.output.state || 'state.json');
const runLogPath = path.join(outDir, cfg.output.runLog || 'run.log');
let lastState = null;
if (fs.existsSync(statePath)) {
  try { lastState = JSON.parse(fs.readFileSync(statePath, 'utf8')); } catch { lastState = null; }
}

const uploadCfg = {
  // none=只出产物；worker=推送 Worker 导入接口；d1-rest=直连 D1 REST；turso=直连 Turso HTTP
  mode: (process.env.UPLOAD_MODE || cfg.upload?.mode || 'none').toLowerCase(),
  endpoint: process.env.IMPORT_ENDPOINT || cfg.upload?.endpoint || '',
  token: process.env.IMPORT_TOKEN || cfg.upload?.token || '',
  batchSize: Number(process.env.IMPORT_BATCH_SIZE || cfg.upload?.batchSize || 500),
  accountId: process.env.D1_ACCOUNT_ID || cfg.d1?.accountId || '',
  databaseId: process.env.D1_DATABASE_ID || cfg.d1?.databaseId || '',
  apiToken: process.env.D1_API_TOKEN || cfg.d1?.apiToken || '',
  tursoUrl: process.env.TURSO_DB_URL || cfg.turso?.url || '',
  tursoToken: process.env.TURSO_DB_AUTH_TOKEN || cfg.turso?.authToken || '',
};

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function listUrl(src, page) {
  return `${src.baseUrl}/?ac=videolist&pg=${page}`;
}

// 探测接口排序方向：拉末页后交给 order.compareOrder 比较首页/末页首条。
async function detectOrder(src, first, pagecount) {
  let last;
  try {
    last = await fetchJson(listUrl(src, pagecount));
  } catch {
    return compareOrder(first, null, pagecount);
  }
  return compareOrder(first, last, pagecount);
}

async function fetchJson(url) {
  let lastErr;
  for (let attempt = 1; attempt <= fetchCfg.retries; attempt += 1) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), fetchCfg.timeoutMs);
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': UA, Accept: 'application/json' },
        signal: ctrl.signal,
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        // 429 与 5xx 视为可重试；其余 4xx（鉴权/参数错误）不重试
        const retryable = res.status === 429 || res.status >= 500;
        const err = new Error(`HTTP ${res.status}: ${text.slice(0, 120)}`);
        err.retryable = retryable;
        throw err;
      }
      return await res.json();
    } catch (err) {
      lastErr = err;
      // 网络/超时错误默认可重试；明确不可重试的 4xx 直接抛出
      if (err.retryable === false || attempt === fetchCfg.retries) throw err;
      // 指数退避：base, 2×base, 4×base ...
      await sleep(fetchCfg.retryDelayMs * 2 ** (attempt - 1));
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

// —— checkpoint：donePages 供 full 断点续爬；seen 为跨运行累积的历史条目（source_key:vod_id），增量据此判断边界 ——
const cpPath = path.join(outDir, cfg.output.checkpoint);
const fullRebuild = String(process.env.FULL_REBUILD || 'false').toLowerCase() === 'true';
let checkpoint = { donePages: [], seen: [] };
if (!fullRebuild && fs.existsSync(cpPath)) {
  try { checkpoint = JSON.parse(fs.readFileSync(cpPath, 'utf8')); } catch { checkpoint = { donePages: [], seen: [] }; }
}
const seen = new Set(checkpoint.seen || []);
const donePages = new Set(checkpoint.donePages || []);

function persistCheckpoint() {
  fs.writeFileSync(
    cpPath,
    JSON.stringify({ donePages: [...donePages], seen: [...seen] }, null, 0)
  );
}

// 增量边界判定阈值（config.fetch.incremental 可覆盖）
const incCfg = fetchCfg.incremental || {};
const minPages = Number(incCfg.minPages || 1);
const maxPages = Number(incCfg.maxPages || 0) || Number(process.env.LATEST_PAGES || latestPages || 0);
const stopThreshold = Number(incCfg.stopThreshold ?? 0.6);
const stopConsecutive = Number(incCfg.stopConsecutive ?? 2);

const allRecords = [];
const failures = [];

function writeFailures(pages, uploadFailures) {
  fs.writeFileSync(
    path.join(outDir, cfg.output.failures),
    JSON.stringify({ pages, upload: uploadFailures || [] }, null, 2)
  );
}

// 抓取单个来源：探测排序方向 → 从最新端翻页；增量按历史边界自动停止，全量并发断点续爬。单源失败不影响其他源。
async function fetchSource(src) {
  const records = [];
  const srcFailures = [];
  const categoryCounts = {};
  let okPages = 0;
  let hitSeen = 0;
  let orderInfo = { order: 'desc', latestPage: 1, oldestPage: 0, basis: 'fallback' };
  let stopReason = '';
  console.log(`[source] ${src.name} (${src.key}) ${src.baseUrl}`);

  const empty = () => ({ records, failures: srcFailures, pagecount: 0, okPages, categoryCounts, hitSeen, order: orderInfo, stopReason });

  let first;
  try {
    first = await fetchJson(listUrl(src, 1));
  } catch (err) {
    const message = String(err && err.message ? err.message : err);
    srcFailures.push({ source: src.key, page: 1, error: message });
    console.error(`[fail][${src.key}] 首页拉取失败: ${message}`);
    return empty();
  }
  const pagecount = Number(first.pagecount) || 0;
  const total = Number(first.total) || 0;
  console.log(`[meta][${src.key}] 总数 ${total}，总页数 ${pagecount}`);
  if (pagecount <= 0) {
    console.error(`[warn][${src.key}] 源站未返回 pagecount，跳过`);
    return empty();
  }

  const pageLimit = Number(process.env.PAGE_LIMIT || 0);

  if (mode === 'incremental') {
    // 探测排序方向，从最新端往最老端翻页
    orderInfo = await detectOrder(src, first, pagecount);
    console.log(`[order][${src.key}] 排序=${orderInfo.order}（${orderInfo.order === 'asc' ? '旧在前，最新端=末页' : '新在前，最新端=首页'}）依据=${orderInfo.basis}`);

    let seq = [];
    if (orderInfo.order === 'asc') {
      for (let n = pagecount; n >= 1; n -= 1) seq.push(n);
    } else {
      for (let n = 1; n <= pagecount; n += 1) seq.push(n);
    }
    const cap = pageLimit > 0 ? pageLimit : maxPages;
    if (cap > 0) seq = seq.slice(0, cap);

    let consecHit = 0;
    for (const page of seq) {
      let data;
      try {
        data = await fetchJson(listUrl(src, page));
      } catch (err) {
        const message = String(err && err.message ? err.message : err);
        srcFailures.push({ source: src.key, page, error: message });
        console.error(`[fail][${src.key}] 第 ${page} 页: ${message}`);
        continue;
      }
      const list = Array.isArray(data.list) ? data.list : [];
      const pageSeen = new Set();
      let hit = 0;
      let totalItem = 0;
      for (const item of list) {
        const rec = mapVod(item, src.key, src.name);
        if (fetchCfg.filterAdult && isAdult(rec.type_name)) continue;
        if (!matchCategory(rec.type_name)) continue;
        if (!rec.vod_id) continue;
        const dedupKey = `${src.key}:${rec.vod_id}`;
        if (seen.has(dedupKey)) hit += 1;
        if (pageSeen.has(rec.vod_id)) continue;
        pageSeen.add(rec.vod_id);
        seen.add(dedupKey);
        records.push(rec);
        categoryCounts[rec.type_name] = (categoryCounts[rec.type_name] || 0) + 1;
        totalItem += 1;
      }
      okPages += 1;
      hitSeen += hit;

      // 边界判定：进入历史区域（整页已采，或连续多页已采占比达标）即停止
      const verdict = evalStop({ hit, total: totalItem, okPages, consecHit, minPages, threshold: stopThreshold, consecutive: stopConsecutive });
      consecHit = verdict.consecHit;
      if (verdict.stop) {
        stopReason = verdict.reason;
        console.log(`[stop][${src.key}] 第 ${page} 页命中已采 ${hit}/${totalItem}（${stopReason}），停止翻页`);
        break;
      }
      const incDelay = Number(fetchCfg.pageDelayMs ?? 800);
      if (incDelay > 0) await sleep(incDelay);
    }
    if (!stopReason) stopReason = '到达页数上限或末页';
    persistCheckpoint();
  } else {
    // 全量模式：断点续爬 + 跨页去重，并发抓取
    const queue = [];
    for (let n = 1; n <= pagecount; n += 1) {
      if (!donePages.has(`${src.key}:${n}`)) queue.push(n);
    }
    const target = pageLimit > 0 ? queue.slice(0, pageLimit) : queue;
    console.log(`[plan][${src.key}] 待抓 ${target.length} 页`);

    const pageDelay = Number(fetchCfg.pageDelayMs ?? 800);
    let cursor = 0;
    async function worker() {
      while (cursor < target.length) {
        const page = target[cursor];
        cursor += 1;
        try {
          const data = await fetchJson(listUrl(src, page));
          const list = Array.isArray(data.list) ? data.list : [];
          const pageSeen = new Set();
          for (const item of list) {
            const rec = mapVod(item, src.key, src.name);
            if (fetchCfg.filterAdult && isAdult(rec.type_name)) continue;
            if (!matchCategory(rec.type_name)) continue;
            if (!rec.vod_id) continue;
            const dedupKey = `${src.key}:${rec.vod_id}`;
            if (seen.has(dedupKey)) continue;
            if (pageSeen.has(rec.vod_id)) continue;
            pageSeen.add(rec.vod_id);
            seen.add(dedupKey);
            records.push(rec);
            categoryCounts[rec.type_name] = (categoryCounts[rec.type_name] || 0) + 1;
          }
          donePages.add(`${src.key}:${page}`);
          okPages += 1;
        } catch (err) {
          const message = String(err && err.message ? err.message : err);
          srcFailures.push({ source: src.key, page, error: message });
          console.error(`[fail][${src.key}] 第 ${page} 页: ${message}`);
        }
        persistCheckpoint();
        if (pageDelay > 0) await sleep(pageDelay);
      }
    }
    await Promise.all(Array.from({ length: fetchCfg.concurrency }, worker));
  }

  return { records, failures: srcFailures, pagecount, okPages, categoryCounts, hitSeen, order: orderInfo, stopReason };
}

const startedAt = new Date().toISOString();
const startedMs = Date.now();
console.log(`[mode] ${mode}${mode === 'incremental' ? '（自动探测方向，命中历史即停）' : ''}`);
let totalPages = 0;
const sourceReports = [];
for (const src of sources) {
  let r;
  try {
    r = await fetchSource(src);
  } catch (err) {
    const message = String(err && err.message ? err.message : err);
    failures.push({ source: src.key, page: 0, error: message });
    console.error(`[fail][${src.key}] 整源失败，继续下一源: ${message}`);
    r = { records: [], failures: [{ source: src.key, page: 0, error: message }], pagecount: 0, okPages: 0, categoryCounts: {}, hitSeen: 0, order: null, stopReason: '整源失败' };
  }
  allRecords.push(...r.records);
  failures.push(...r.failures);
  totalPages += r.pagecount;
  sourceReports.push({
    key: src.key,
    name: src.name,
    status: r.records.length === 0 ? 'failed' : (r.failures.length === 0 ? 'ok' : 'partial'),
    pagecount: r.pagecount,
    okPages: r.okPages,
    records: r.records.length,
    failures: r.failures.length,
    hitSeen: r.hitSeen || 0,
    order: r.order || null,
    stopReason: r.stopReason || '',
    categoryCounts: r.categoryCounts,
  });
}

// —— 写 JSONL ——
const jsonlPath = path.join(outDir, cfg.output.jsonl);
fs.writeFileSync(jsonlPath, ''); // 每次以本批记录覆盖，避免跨运行重复
const jsonl = fs.createWriteStream(jsonlPath, { flags: 'a' });
for (const rec of allRecords) {
  jsonl.write(`${JSON.stringify(rec)}\n`);
}
await new Promise((resolve) => jsonl.end(resolve));

// —— 写 SQL（方案 B 双表：主表 vod_items + 源映射 vod_item_sources） ——
const sqlPath = path.join(outDir, cfg.output.sql);
const ITEM_COLS = [
  'name', 'name_norm', 'pic', 'type_name', 'year', 'area', 'remarks', 'en', 'actor', 'director', 'blurb',
];

function itemSql(rec) {
  const vals = ITEM_COLS.map((c) => sqlValue(rec[c])).join(', ');
  return (
    `INSERT INTO vod_items (${ITEM_COLS.join(', ')}, synced_at) VALUES (${vals}, datetime('now')) ` +
    `ON CONFLICT(name_norm) DO UPDATE SET ` +
    `pic=excluded.pic, type_name=excluded.type_name, year=excluded.year, area=excluded.area, ` +
    `remarks=excluded.remarks, en=excluded.en, actor=excluded.actor, director=excluded.director, ` +
    `blurb=excluded.blurb, synced_at=datetime('now');`
  );
}

function sourceSql(rec) {
  const literals = [
    sqlValue(rec.source_key), sqlValue(rec.source_name), sqlValue(rec.vod_id),
    sqlValue(rec.play_from), sqlValue(rec.episodes_json),
  ].join(', ');
  return (
    `INSERT INTO vod_item_sources (item_id, source_key, source_name, vod_id, play_from, episodes_json) ` +
    `SELECT i.id, ${literals} FROM vod_items i WHERE i.name_norm = ${sqlValue(rec.name_norm)} ` +
    `ON CONFLICT(source_key, vod_id) DO UPDATE SET ` +
    `source_name=excluded.source_name, play_from=excluded.play_from, episodes_json=excluded.episodes_json;`
  );
}

const lines = [
  '-- oetv 影片元数据（由 scripts/fetch.mjs 生成，方案 B 双表）',
  `-- sources: ${sources.map((s) => `${s.name} (${s.key})`).join(', ')}`,
  `-- mode: ${mode}`,
  'BEGIN TRANSACTION;',
];
for (const rec of allRecords) {
  lines.push(itemSql(rec));
  lines.push(sourceSql(rec));
}
lines.push('COMMIT;');
fs.writeFileSync(sqlPath, lines.join('\n'));

// —— 可选：分批推送到 Worker 导入接口 ——
function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

async function uploadToWorker(records) {
  if (!uploadCfg.endpoint || !uploadCfg.token) {
    console.warn('[upload:worker] 未配置 endpoint/token，跳过推送');
    return { pushed: 0, batches: 0, failures: [] };
  }
  const failures = [];
  const batches = chunk(records, uploadCfg.batchSize);
  let pushed = 0;
  for (let i = 0; i < batches.length; i += 1) {
    const batch = batches[i];
    let ok = false;
    let lastErr;
    for (let attempt = 1; attempt <= fetchCfg.retries; attempt += 1) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), fetchCfg.timeoutMs);
      try {
        const res = await fetch(uploadCfg.endpoint, {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${uploadCfg.token}`,
            'Content-Type': 'application/json',
            'User-Agent': UA,
          },
          body: JSON.stringify({ items: batch }),
          signal: ctrl.signal,
        });
        clearTimeout(timer);
        if (!res.ok) {
          const text = await res.text();
          throw new Error(`HTTP ${res.status}: ${text.slice(0, 120)}`);
        }
        ok = true;
        break;
      } catch (err) {
        lastErr = err;
        await sleep(fetchCfg.retryDelayMs * 2 ** (attempt - 1));
      } finally {
        clearTimeout(timer);
      }
    }
    if (ok) {
      pushed += batch.length;
      console.log(`[upload] 批次 ${i + 1}/${batches.length} 写入 ${batch.length} 条`);
    } else {
      failures.push({ batch: i + 1, error: String(lastErr && lastErr.message ? lastErr.message : lastErr) });
      console.error(`[upload] 批次 ${i + 1} 失败: ${lastErr && lastErr.message ? lastErr.message : lastErr}`);
    }
  }
  return { pushed, batches: batches.length, failures };
}

async function uploadD1Rest(records) {
  if (!uploadCfg.accountId || !uploadCfg.databaseId || !uploadCfg.apiToken) {
    console.warn('[upload:d1-rest] 未配置 accountId/databaseId/apiToken，跳过推送');
    return { pushed: 0, batches: 0, failures: [] };
  }
  try {
    const client = new D1RestClient({
      accountId: uploadCfg.accountId,
      databaseId: uploadCfg.databaseId,
      apiToken: uploadCfg.apiToken,
      batchSize: uploadCfg.batchSize,
      timeoutMs: fetchCfg.timeoutMs,
      retries: fetchCfg.retries,
      retryDelayMs: fetchCfg.retryDelayMs,
      baseUrl: process.env.D1_BASE_URL || undefined,
    });
    const r = await syncD1Records(client, records);
    console.log(`[upload:d1-rest] 主表记录 ${r.items}（新增+更新），源映射 ${r.sources}，批次 ${r.batches}`);
    return { pushed: r.sources, batches: r.batches, failures: [] };
  } catch (err) {
    const message = String(err && err.message ? err.message : err);
    console.error(`[upload:d1-rest] 失败: ${message}`);
    return { pushed: 0, batches: 0, failures: [{ error: message }] };
  }
}

async function uploadTurso(records) {
  if (!uploadCfg.tursoUrl || !uploadCfg.tursoToken) {
    console.warn('[upload:turso] 未配置 TURSO_DB_URL / TURSO_DB_AUTH_TOKEN，跳过推送');
    return { pushed: 0, batches: 0, failures: [] };
  }
  try {
    const client = new TursoClient({
      url: uploadCfg.tursoUrl,
      authToken: uploadCfg.tursoToken,
      batchSize: uploadCfg.batchSize,
      timeoutMs: fetchCfg.timeoutMs,
      retries: fetchCfg.retries,
      retryDelayMs: fetchCfg.retryDelayMs,
    });
    const r = await syncTursoRecords(client, records);
    console.log(`[upload:turso] 主表记录 ${r.items}（新增+更新），源映射 ${r.sources}，批次 ${r.batches}`);
    return { pushed: r.sources, batches: r.batches, failures: [] };
  } catch (err) {
    const message = String(err && err.message ? err.message : err);
    console.error(`[upload:turso] 失败: ${message}`);
    return { pushed: 0, batches: 0, failures: [{ error: message }] };
  }
}

let uploadResult = { pushed: 0, batches: 0, failures: [] };
if (uploadCfg.mode === 'worker') {
  uploadResult = await uploadToWorker(allRecords);
} else if (uploadCfg.mode === 'd1-rest') {
  uploadResult = await uploadD1Rest(allRecords);
} else if (uploadCfg.mode === 'turso') {
  uploadResult = await uploadTurso(allRecords);
} else {
  console.log('[upload] 未启用上传（mode=none），仅产出本地文件');
}

// —— 失败清单 ——
writeFailures(failures, uploadResult.failures);

// —— 运行汇总：状态文件（本次摘要 + 上次对比）+ 追加运行日志 ——
const finishedAt = new Date().toISOString();
const durationMs = Date.now() - startedMs;
const categoryTotals = {};
for (const rep of sourceReports) {
  for (const [cat, n] of Object.entries(rep.categoryCounts || {})) {
    categoryTotals[cat] = (categoryTotals[cat] || 0) + n;
  }
}
// 成功页数按各源实际抓取页汇总（增量模式没有 checkpoint 页集合，用 donePages.size 会恒为 0）
const okPagesTotal = sourceReports.reduce((a, r) => a + (r.okPages || 0), 0);
const state = {
  startedAt,
  finishedAt,
  durationMs,
  mode,
  totalRecords: allRecords.length,
  totalPages,
  okPages: okPagesTotal,
  failures: failures.length,
  upload: { mode: uploadCfg.mode, pushed: uploadResult.pushed, batches: uploadResult.batches, failures: uploadResult.failures.length },
  sources: sourceReports,
  categoryCounts: categoryTotals,
  previous: lastState ? { startedAt: lastState.startedAt, totalRecords: lastState.totalRecords } : null,
};
fs.writeFileSync(statePath, JSON.stringify(state, null, 2));

const logLine = `[${finishedAt}] mode=${mode} 耗时=${(durationMs / 1000).toFixed(1)}s 记录=${allRecords.length} 成功页=${okPagesTotal}/${totalPages} 失败=${failures.length} 推送=${uploadResult.pushed} 源=[${sourceReports.map((s) => `${s.key}:${s.status}(${s.records})`).join(', ')}]\n`;
fs.appendFileSync(runLogPath, logLine);

console.log('—— 完成 ——');
for (const rep of sourceReports) {
  const dir = rep.order ? ` 排序=${rep.order.order}(${rep.order.basis})` : '';
  const hit = rep.hitSeen ? ` 已采命中=${rep.hitSeen}` : '';
  const stop = rep.stopReason ? ` 停止=${rep.stopReason}` : '';
  console.log(`[源] ${rep.name} (${rep.key}) 状态=${rep.status} 页=${rep.okPages}/${rep.pagecount} 记录=${rep.records} 失败=${rep.failures}${dir}${hit}${stop}`);
}
console.log(`页数: 成功 ${okPagesTotal}/${totalPages}，失败 ${failures.length}`);
console.log(`记录: ${allRecords.length} 条（去重后）`);
if (uploadCfg.mode !== 'none') {
  console.log(`推送(${uploadCfg.mode}): ${uploadResult.pushed}/${allRecords.length} 条，失败批次 ${uploadResult.failures.length}`);
}
console.log(`JSONL: ${path.relative(root, jsonlPath)}`);
console.log(`SQL:   ${path.relative(root, sqlPath)}`);
console.log(`状态: ${path.relative(root, statePath)}`);

// 退出口径：上传批次失败，或全部源都未采到任何记录，才算失败退出；
// 单源/单页偶发 403/503 只记入 failures 与日志，不拖垮整次任务。
const uploadFailed = uploadResult.failures.length > 0;
const collectedNothing = allRecords.length === 0;
const exitCode = uploadFailed || collectedNothing ? 2 : 0;
const status = collectedNothing ? 'failed' : (failures.length > 0 || uploadFailed ? 'partial' : 'ok');

// —— 运行日志落库：写到 sync_runs，多个仓库 / 多个 workflow 共用同一张表 ——
// 默认用影片库凭证（同库不同表）；想放独立日志库时配 LOG_TURSO_DB_URL / LOG_TURSO_DB_AUTH_TOKEN。
async function writeRunLog() {
  if (String(process.env.LOG_TO_DB || 'true').toLowerCase() === 'false') {
    console.log('[runlog] LOG_TO_DB=false，跳过日志落库');
    return;
  }
  const logUrl = (process.env.LOG_TURSO_DB_URL || uploadCfg.tursoUrl || '').trim();
  const logToken = (process.env.LOG_TURSO_DB_AUTH_TOKEN || uploadCfg.tursoToken || '').trim();
  if (!logUrl || !logToken) {
    console.warn('[runlog] 无日志库凭证（LOG_TURSO_DB_URL 或 TURSO_DB_URL），跳过日志落库');
    return;
  }
  try {
    const client = new TursoClient({
      url: logUrl,
      authToken: logToken,
      timeoutMs: fetchCfg.timeoutMs,
      retries: fetchCfg.retries,
      retryDelayMs: fetchCfg.retryDelayMs,
    });
    await recordRun(client, {
      run_id: process.env.RUN_ID || null,
      job: process.env.JOB_NAME || (mode === 'full' ? 'full' : 'incremental'),
      mode,
      trigger: process.env.RUN_TRIGGER || 'local',
      repo: process.env.RUN_REPO || null,
      actor: process.env.RUN_ACTOR || null,
      started_at: state.startedAt,
      finished_at: state.finishedAt,
      duration_ms: state.durationMs,
      records: state.totalRecords,
      pages_ok: state.okPages,
      pages_total: state.totalPages,
      failures: state.failures,
      upload_mode: state.upload.mode,
      pushed: state.upload.pushed,
      upload_failures: state.upload.failures,
      status,
      exit_code: exitCode,
      sources_json: state.sources,
      message: failures.slice(0, 5)
        .map((f) => `${f.source || '-'}#${f.page || 0}: ${String(f.error || '').slice(0, 80)}`)
        .join(' | ') || null,
    });
    console.log(`[runlog] 已写入 sync_runs：status=${status} exit=${exitCode}`);
  } catch (err) {
    const msg = err && err.message ? err.message : String(err);
    console.warn(`[runlog] 日志落库失败（不影响主任务）: ${msg}`);
    if (/no such table|sync_runs/i.test(msg)) {
      console.warn('[runlog] 提示：先执行 node scripts/init-turso.mjs 建 sync_runs 表');
    }
  }
}

await writeRunLog();

if (exitCode) process.exit(exitCode);
