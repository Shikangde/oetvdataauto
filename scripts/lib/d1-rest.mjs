/**
 * Cloudflare D1 REST API 直传适配器（不经过 Worker、不需要本地 wrangler）。
 *
 * 端点：POST /accounts/{account_id}/d1/database/{database_id}/query
 * 鉴权：Authorization: Bearer <API Token>（需 D1 Write 权限）
 * 批量：body { batch: [{ sql, params }, ...] }
 *
 * 方案 B 归并（与 turso.mjs 同口径，upsert 冲突即更新）：
 *  - 主表 vod_items 按 name_norm 唯一：新片插入，已存在片刷新可变字段
 *  - 源映射 vod_item_sources 按 (source_key, vod_id) 唯一：冲突覆盖最新线路与剧集
 *  - 先落主表，再回查 id 回填源映射，最后重算 source_count
 */

const BASE = 'https://api.cloudflare.com/client/v4';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export class D1RestClient {
  constructor({ accountId, databaseId, apiToken, batchSize = 500, timeoutMs = 15000, retries = 3, retryDelayMs = 1500, baseUrl }) {
    if (!accountId || !databaseId || !apiToken) {
      throw new Error('D1 REST 缺少 accountId / databaseId / apiToken');
    }
    this.accountId = accountId;
    this.databaseId = databaseId;
    this.apiToken = apiToken;
    this.batchSize = batchSize;
    this.timeoutMs = timeoutMs;
    this.retries = retries;
    this.retryDelayMs = retryDelayMs;
    const root = baseUrl || BASE;
    this.url = `${root}/accounts/${accountId}/d1/database/${databaseId}/query`;
  }

  async _request(body) {
    let lastErr;
    for (let attempt = 1; attempt <= this.retries; attempt += 1) {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), this.timeoutMs);
      try {
        const res = await fetch(this.url, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${this.apiToken}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify(body),
          signal: ctrl.signal,
        });
        clearTimeout(timer);
        const text = await res.text();
        let json;
        try { json = JSON.parse(text); } catch { json = { raw: text }; }
        if (!res.ok || json.success === false) {
          const msg = json.errors?.map((e) => e.message).join('; ') || text.slice(0, 160);
          throw new Error(`D1 API HTTP ${res.status}: ${msg}`);
        }
        return json;
      } catch (err) {
        lastErr = err;
        await sleep(this.retryDelayMs * attempt);
      } finally {
        clearTimeout(timer);
      }
    }
    throw lastErr;
  }

  query(sql, params = []) {
    return this._request({ sql, params });
  }

  batch(queries) {
    if (queries.length === 0) return Promise.resolve({ success: true, result: [] });
    return this._request({ batch: queries });
  }

  /** 拉取主表 name_norm → id 映射。 */
  async loadItemMap() {
    const json = await this.query('SELECT id, name_norm FROM vod_items');
    const rows = json.result?.[0]?.results || [];
    const map = new Map();
    for (const r of rows) map.set(r.name_norm, r.id);
    return map;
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
 * 归并并提交一批记录到 D1（方案 B）。
 * 写入语义：冲突即更新（upsert），与 turso.mjs 同口径。
 *  - 主表按 name_norm 唯一：新片插入；已存在片刷新可变字段。
 *  - 源映射按 (source_key, vod_id) 唯一：冲突覆盖最新线路与剧集。
 * @returns {{ items: number, sources: number, batches: number }}
 */
export async function syncRecords(client, records) {
  if (records.length === 0) return { items: 0, sources: 0, batches: 0 };

  // 1. 现有主表映射
  const itemMap = await client.loadItemMap();
  let localId = 0;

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
      itemId = `local_${localId++}`;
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
    await client.batch(group.map((rec) => ({ sql: itemSql, params: itemParams(rec) })));
    batches += 1;
  }

  // 3. 回查主表，回填真实 item_id（本地临时 id → 真实自增 id）
  const realMap = await client.loadItemMap();
  const localToNorm = new Map();
  for (const [norm, id] of itemMap) {
    if (String(id).startsWith('local_')) localToNorm.set(id, norm);
  }
  for (const row of sourceRows) {
    if (String(row.itemId).startsWith('local_')) {
      const norm = localToNorm.get(row.itemId);
      row.itemId = realMap.get(norm) ?? row.itemId;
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
        params: [row.itemId, row.source_key, row.source_name, row.vod_id, row.play_from, row.episodes_json],
      }))
    );
    batches += 1;
  }

  // 5. 重算每个主表关联源数
  await client.query(
    `UPDATE vod_items SET source_count = (SELECT COUNT(*) FROM vod_item_sources s WHERE s.item_id = vod_items.id)`
  );

  return { items: upsertItems.length, sources: sourceRows.length, batches };
}
