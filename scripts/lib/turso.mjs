/**
 * Turso（libSQL）HTTP pipeline 写入适配器（Node 侧，零三方依赖，内置 fetch）。
 *
 * 端点：POST {url}/v2/pipeline
 * 鉴权：Authorization: Bearer <authToken>
 * 请求体：{ requests: [{ type:'execute', stmt:{ sql, args:[{type,value}] } }] }
 *
 * 方案 B 归并（与 d1-rest.mjs 同口径，upsert 冲突即更新）：
 *  - 主表 vod_items 按 name_norm 唯一：新片插入，已存在片刷新可变字段
 *  - 源映射 vod_item_sources 按 (source_key, vod_id) 唯一：冲突覆盖最新线路与剧集
 *  - 先落主表，再回查 id 回填源映射，最后重算 source_count
 */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function toArg(v) {
  if (v == null) return { type: 'null', value: '' };
  if (typeof v === 'number') {
    return Number.isInteger(v) ? { type: 'integer', value: String(v) } : { type: 'float', value: String(v) };
  }
  return { type: 'text', value: String(v) };
}

/** 解包回包单元格：{ type, value } -> 原始 JS 值；null 类型还原为 null。 */
function unwrap(v) {
  if (v == null) return null;
  if (typeof v === 'object') {
    if (v.type === 'null') return null;
    return v.value;
  }
  return v;
}

export class TursoClient {
  constructor({ url, authToken, batchSize = 500, timeoutMs = 15000, retries = 3, retryDelayMs = 1500 }) {
    if (!url || !authToken) throw new Error('Turso 缺少 url / authToken');
    this.authToken = authToken;
    this.batchSize = batchSize;
    this.timeoutMs = timeoutMs;
    this.retries = retries;
    this.retryDelayMs = retryDelayMs;
    const base = url.trim().replace(/\/+$/, '').replace(/^libsql:/, 'https:');
    this.url = `${base}/v2/pipeline`;
  }

  async pipeline(stmts) {
    let lastErr;
    for (let attempt = 1; attempt <= this.retries; attempt += 1) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
      try {
        const body = {
          requests: stmts.map((s) => ({
            type: 'execute',
            stmt: { sql: s.sql, args: (s.args ?? []).map(toArg) },
          })),
        };
        const res = await fetch(this.url, {
          method: 'POST',
          headers: { Authorization: `Bearer ${this.authToken}`, 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        });
        clearTimeout(timer);
        const text = await res.text();
        let json;
        try { json = JSON.parse(text); } catch { json = { raw: text }; }
        if (!res.ok) throw new Error(`Turso HTTP ${res.status}: ${text.slice(0, 160)}`);
        return json.results ?? [];
      } catch (err) {
        lastErr = err;
        await sleep(this.retryDelayMs * attempt);
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr;
  }

  async query(sql, params = []) {
    const [out] = await this.pipeline([{ sql, args: params }]);
    const result = out?.response?.result;
    const cols = (result?.cols ?? []).map((c) => c.name ?? '');
    const rows = result?.rows ?? [];
    return rows.map((r) => Object.fromEntries(cols.map((c, i) => [c, unwrap(r[i])])));
  }

  batch(stmts) {
    if (stmts.length === 0) return Promise.resolve([]);
    return this.pipeline(stmts);
  }
}

function chunk(arr, size) {
  const out = [];
  for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
  return out;
}

const ITEM_COLUMNS = ['name', 'name_norm', 'pic', 'type_name', 'year', 'area', 'remarks', 'en', 'actor', 'director', 'blurb'];

function itemParams(rec) {
  return ITEM_COLUMNS.map((c) => rec[c] ?? null);
}

/**
 * 归并并提交一批记录到 Turso（方案 B）。
 * 写入语义：冲突即更新（upsert）。
 *  - 主表按 name_norm 唯一：新片插入；已存在片刷新可变字段（封面/分类/年份/地区/备注/演员/导演/简介），片名与归并键不动。
 *  - 源映射按 (source_key, vod_id) 唯一：冲突时覆盖最新线路与剧集 JSON（剧集进度随之刷新）。
 * @returns {{ items: number, sources: number, batches: number }}
 */
export async function syncRecords(client, records) {
  if (records.length === 0) return { items: 0, sources: 0, batches: 0 };

  // 1. 现有主表映射
  const existing = await client.query('SELECT id, name_norm FROM vod_items');
  const itemMap = new Map();
  for (const r of existing) itemMap.set(r.name_norm, r.id);

  const sourceRows = [];
  const seenSource = new Set();
  const upsertItems = [];

  for (const rec of records) {
    if (!rec.name_norm || !rec.vod_id) continue;
    const sourceKey = rec.source_key;
    const sourceDupKey = `${sourceKey}::${rec.vod_id}`;
    if (seenSource.has(sourceDupKey)) continue;
    seenSource.add(sourceDupKey);

    let itemId = itemMap.get(rec.name_norm);
    if (itemId == null) {
      itemId = `local_${upsertItems.length}`;
      itemMap.set(rec.name_norm, itemId);
    }
    upsertItems.push(rec);
    sourceRows.push({
      itemId,
      source_key: sourceKey,
      source_name: rec.source_name ?? null,
      vod_id: rec.vod_id,
      play_from: rec.play_from ?? null,
      episodes_json: rec.episodes_json ?? null,
    });
  }

  let batches = 0;

  // 2. 主表 upsert：新片插入，已存在片更新可变字段
  const itemSql =
    `INSERT INTO vod_items (${ITEM_COLUMNS.join(', ')}, synced_at) ` +
    `VALUES (${ITEM_COLUMNS.map(() => '?').join(', ')}, datetime('now')) ` +
    `ON CONFLICT(name_norm) DO UPDATE SET ` +
    `pic=excluded.pic, type_name=excluded.type_name, year=excluded.year, area=excluded.area, ` +
    `remarks=excluded.remarks, en=excluded.en, actor=excluded.actor, director=excluded.director, ` +
    `blurb=excluded.blurb, synced_at=datetime('now')`;
  for (const group of chunk(upsertItems, client.batchSize)) {
    await client.batch(group.map((rec) => ({ sql: itemSql, args: itemParams(rec) })));
    batches += 1;
  }

  // 3. 回查主表，回填真实 item_id
  const after = await client.query('SELECT id, name_norm FROM vod_items');
  const afterMap = new Map();
  for (const r of after) afterMap.set(r.name_norm, r.id);
  const localToNorm = new Map();
  for (const [norm, id] of itemMap) {
    if (String(id).startsWith('local_')) localToNorm.set(id, norm);
  }
  for (const row of sourceRows) {
    if (String(row.itemId).startsWith('local_')) {
      const norm = localToNorm.get(row.itemId);
      row.itemId = afterMap.get(norm) ?? row.itemId;
    }
  }

  // 4. 源映射 upsert：冲突即覆盖最新线路与剧集
  const sourceSql =
    `INSERT INTO vod_item_sources (item_id, source_key, source_name, vod_id, play_from, episodes_json, synced_at) ` +
    `VALUES (?, ?, ?, ?, ?, ?, datetime('now')) ` +
    `ON CONFLICT(source_key, vod_id) DO UPDATE SET ` +
    `source_name=excluded.source_name, play_from=excluded.play_from, episodes_json=excluded.episodes_json, synced_at=datetime('now')`;
  for (const group of chunk(sourceRows, client.batchSize)) {
    await client.batch(
      group.map((row) => ({
        sql: sourceSql,
        args: [row.itemId, row.source_key, row.source_name, row.vod_id, row.play_from, row.episodes_json],
      }))
    );
    batches += 1;
  }

  // 5. 重算 source_count
  await client.batch([
    { sql: `UPDATE vod_items SET source_count = (SELECT COUNT(*) FROM vod_item_sources s WHERE s.item_id = vod_items.id)` },
  ]);

  return { items: upsertItems.length, sources: sourceRows.length, batches };
}
