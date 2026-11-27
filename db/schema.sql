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

-- 采集运行日志：把每次运行（增量 / 全量，任一仓库、任一 workflow）的摘要集中写进一张表，
-- 这样多个仓库都能写、也都能读，不必去各仓库的 Actions 页面翻日志。
-- 日志与影片数据同库但不同表，互不干扰；如要彻底隔离，把 LOG_TURSO_DB_URL 指向新库即可。
CREATE TABLE IF NOT EXISTS sync_runs (
  id              INTEGER PRIMARY KEY AUTOINCREMENT,
  run_id          TEXT,                          -- GitHub run_id（本地运行留空）
  job             TEXT    NOT NULL,              -- incremental / full
  mode            TEXT,                          -- 本次实际采集模式
  trigger         TEXT,                          -- schedule / workflow_dispatch / local
  repo            TEXT,                          -- 哪个仓库触发的
  actor           TEXT,                          -- 触发人
  started_at      TEXT,
  finished_at     TEXT    NOT NULL DEFAULT (datetime('now')),
  duration_ms     INTEGER,
  records         INTEGER NOT NULL DEFAULT 0,    -- 去重后采集条数
  pages_ok        INTEGER NOT NULL DEFAULT 0,
  pages_total     INTEGER NOT NULL DEFAULT 0,
  failures        INTEGER NOT NULL DEFAULT 0,    -- 抓取失败点数
  upload_mode     TEXT,
  pushed          INTEGER NOT NULL DEFAULT 0,
  upload_failures INTEGER NOT NULL DEFAULT 0,    -- 上传失败批次数
  status          TEXT    NOT NULL DEFAULT 'ok', -- ok / partial / failed
  exit_code       INTEGER NOT NULL DEFAULT 0,
  sources_json    TEXT,                          -- 每源明细 [{key,status,records,failures,...}]
  message         TEXT                           -- 失败摘要（有失败时填）
);

CREATE INDEX IF NOT EXISTS idx_sync_runs_finished ON sync_runs (finished_at);
CREATE INDEX IF NOT EXISTS idx_sync_runs_job ON sync_runs (job, finished_at);
