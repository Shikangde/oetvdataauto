-- oetv 影片元数据：方案 B（主表 + 源映射表，按片名归并）
-- 归属：Turso（libSQL）影片库；D1 只存用户数据与后台配置。
-- SQLite / libSQL 兼容。只存元数据与剧集地址引用；视频分片、封面原图不入库。

-- 归一影片主表：同一片名（规范化后）只保留一行
CREATE TABLE IF NOT EXISTS vod_items (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  name         TEXT    NOT NULL,
  name_norm    TEXT    NOT NULL,
  pic          TEXT,
  type_name    TEXT,
  year         TEXT,
  area         TEXT,
  remarks      TEXT,
  en           TEXT,
  actor        TEXT,
  director     TEXT,
  blurb        TEXT,
  source_count INTEGER NOT NULL DEFAULT 1,
  created_at   TEXT    NOT NULL DEFAULT (datetime('now')),
  synced_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (name_norm)
);

CREATE INDEX IF NOT EXISTS idx_vod_items_name ON vod_items (name);
CREATE INDEX IF NOT EXISTS idx_vod_items_norm ON vod_items (name_norm);

-- 源映射表：同一部片在各采集站的 vod_id 与线路剧集
CREATE TABLE IF NOT EXISTS vod_item_sources (
  id           INTEGER PRIMARY KEY AUTOINCREMENT,
  item_id      INTEGER NOT NULL,
  source_key   TEXT    NOT NULL,
  source_name  TEXT,
  vod_id       TEXT    NOT NULL,
  play_from    TEXT,
  episodes_json TEXT,
  synced_at    TEXT    NOT NULL DEFAULT (datetime('now')),
  UNIQUE (source_key, vod_id),
  FOREIGN KEY (item_id) REFERENCES vod_items (id)
);

CREATE INDEX IF NOT EXISTS idx_sources_item ON vod_item_sources (item_id);
CREATE INDEX IF NOT EXISTS idx_sources_key ON vod_item_sources (source_key);
