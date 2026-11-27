# oetv-data-sync

定时提取 MacCMS（苹果 CMS）采集站接口数据的 GitHub 仓库：分页遍历采集站 `provide/vod` 接口，做字段映射、成人过滤、去重、失败重试与断点续爬，产出结构化 **JSONL** 与 **SQL**。

**存储划分**：用户数据（收藏 / 历史 / VIP）与后台配置留在 Cloudflare **D1**；采集的影片元数据（主表 + 源映射）写入 **Turso**（libSQL）。在线写入支持四条通道：`none`（只出产物）/ `worker`（推 Worker 导入接口）/ `d1-rest`（D1 REST 直连）/ `turso`（Turso HTTP pipeline 直连）。

> 只存影片元数据与剧集地址引用；**不下载视频分片、不存封面原图**，封面和播放流仍走外链/Worker 代理。

## 数据模型（方案 B：主表 + 源映射表）

多源合并**只按规范化片名归并**（不使用年份、地区、演员等其他信息辅助判断，部分影片其他信息可能不准）。

- **主表 `vod_items`**：一部片子一行，`name_norm`（小写并去除空白/标点/符号后的规范名）唯一。
- **源映射表 `vod_item_sources`**：同一部片子在各采集站的来源与播放线路，`(source_key, vod_id)` 唯一，外键指向主表。
- 归并流程：先按 `name_norm` 命中已有主表条目；新片名插入主表后回查真实 `id`，再回填源映射；最后重算每条主表的 `source_count`。

## 两种采集模式

| 模式 | 行为 | 写入方式 |
|---|---|---|
| `full`（全量） | 分页遍历全部页，断点续爬、跨页去重 | 双表 upsert 冲突即更新；重复执行不产生重复行，并刷新已有片可变字段与剧集 |
| `incremental`（增量） | 自动探测正序/倒序，从最新端扫到上次已采条目即停 | 主表 upsert 更新可变字段，源映射 upsert 覆盖最新剧集进度 |

## 目录结构

```
oetv-data-sync/
├── .github/workflows/
│   ├── incremental.yml          # 增量任务：每 6 小时 + 手动触发
│   └── full-sync.yml            # 全量任务：每周一次 + 手动触发（与增量完全独立）
├── config.example.json          # 源、模式、并发、过滤、上传通道、产物路径配置
├── .env.example                 # 环境变量覆盖示例（对应 GitHub Secrets）
├── db/schema.sql                # 双表结构 + sync_runs 运行日志表（SQLite / D1 兼容）
├── scripts/
│   ├── fetch.mjs                # 采集主脚本（全量/增量 + 上传分发 + 运行日志落库）
│   ├── init-turso.mjs           # 免 CLI 初始化 Turso 库：执行 schema.sql 并校验表
│   ├── logs.mjs                 # 查看 sync_runs 运行日志（一条命令看增量+全量）
│   └── lib/
│       ├── parse.mjs            # 字段映射 / 剧集解析 / 成人过滤 / 片名规范化
│       ├── d1-rest.mjs          # D1 REST API 客户端 + 方案 B 归并提交
│       ├── turso.mjs            # Turso HTTP pipeline 客户端 + 方案 B 归并提交
│       ├── runlog.mjs           # 运行摘要写入 sync_runs / 读取运行历史
│       └── parse.test.mjs        # 解析库自测
└── out/                         # 运行产物（gitignore，不入库）
```

## 采集口径

- 接口：`{baseUrl}?ac=videolist&pg={页码}`（MacCMS 标准列表接口）
- 多来源：`config.sources` 为数组，每项一个采集站（`key` 来源短码 / `name` 展示名 / `baseUrl` 接口根地址）；脚本逐源抓取、单源失败不影响其他源，跨源同片名由双表自动归并。兼容旧的单 `source` 字段。
- 分页：首页返回 `pagecount`（总页数）、`total`（总数）；逐页抓取，空页即结束。
- 剧集：`vod_play_url` 多线路以 `$$$` 分隔，线路内每集以 `#` 分隔，集内 `集名$地址`；只保留 `http(s)` 直链，剔除 `/share/` 分享页。
- 归并键：片名规范化时去除空白、标点、符号及不可见控制/格式字符；展示名保留上游原样。

## 本地运行

前置：Node.js >= 18（零三方依赖，内置 `fetch`）。

```bash
cp config.example.json config.json

# 全量抓取（默认）
node scripts/fetch.mjs

# 增量：只抓最新 5 页
MODE=incremental LATEST_PAGES=5 node scripts/fetch.mjs

# 调试：只抓前 2 页
PAGE_LIMIT=2 node scripts/fetch.mjs

# 解析自测
node scripts/lib/parse.test.mjs
```

产物输出到 `out/`：

| 文件 | 说明 |
|---|---|
| `vod.jsonl` | 每行一部影片的 JSON 结构化记录 |
| `vod.sql` | 双表批量入库语句（主表 INSERT + 子查询回填源映射） |
| `.checkpoint.json` | 全量模式断点续爬进度（页码 + 已入库 vod_id） |
| `failures.json` | 抓取失败页与上传失败批次 |
| `state.json` | 最近一次运行摘要：起止时间、耗时、各源成败/页数/记录数、分类统计、上次运行对比 |
| `run.log` | 追加式运行日志：每次运行一行，记录耗时、记录数、各源成功/失败 |

## 写入数据库的四条路径

### 方式一：SQL 产物离线导入

```bash
# 1. 建表（目标库尚未建影片表时；Turso / D1 / SQLite 均可执行）
#    Turso: turso db shell <name> < db/schema.sql
#    D1:    wrangler d1 execute <数据库名> --file db/schema.sql

# 2. 导入产物
#    D1: wrangler d1 execute <数据库名> --file out/vod.sql
```

### 方式二：Turso HTTP pipeline 直连（在线，当前主通道）

脚本直接调 Turso SQL-over-HTTP 端点，零原生依赖、内置 fetch：

- 端点：`POST {TURSO_DB_URL}/v2/pipeline`（`TURSO_DB_URL` 取 `turso db show <name> --http-url` 输出的 https 地址）
- 鉴权：`Authorization: Bearer <TURSO_DB_AUTH_TOKEN>`（`turso db tokens create <name>` 生成）
- 批量：body `{ requests: [{ type:'execute', stmt:{ sql, args:[{type,value}] } }] }`
- 归并：`scripts/lib/turso.mjs` 的 `syncRecords` 完成主表落库 → 回查回填 → 源映射写入 → 重算 `source_count`。

环境变量 / Secrets：`UPLOAD_MODE=turso`、`TURSO_DB_URL`、`TURSO_DB_AUTH_TOKEN`。

### 方式三：D1 REST API 直连（在线，备用通道）

不经过 Worker、本地也不需要装 wrangler，脚本直接调 Cloudflare D1 原生 REST 接口：

- 端点：`POST https://api.cloudflare.com/client/v4/accounts/{account_id}/d1/database/{database_id}/query`
- 鉴权：`Authorization: Bearer <API Token>`（Token 需具备 D1 Write 权限）
- 批量：body `{ batch: [{ sql, params }, ...] }`
- 归并：`scripts/lib/d1-rest.mjs` 的 `syncRecords`，口径与 Turso 通道一致。

环境变量 / Secrets：`UPLOAD_MODE=d1-rest`、`D1_ACCOUNT_ID`、`D1_DATABASE_ID`、`D1_API_TOKEN`。

### 方式四：推送 Worker 导入接口（在线）

Worker 侧 `POST /api/admin/import` 已适配方案 B 双表（影片表走 Worker 内的 Turso 客户端）：
- 鉴权：`Authorization: Bearer <ADMIN_KEY>`（与后台同口令，Bearer 方式，不走 cookie）
- 按 `(source_key, vod_id)` 去重；脚本按 `batchSize` 分批。

环境变量 / Secrets：`UPLOAD_MODE=worker`、`IMPORT_ENDPOINT`、`IMPORT_TOKEN`、`IMPORT_BATCH_SIZE`。

## 部署到 GitHub 定时任务

1. 新建仓库，把本目录代码推送上去。
2. Actions 里是**两个互相独立的 workflow**，各自定时、各自手动触发，互不带动：

| 文件 | 任务 | 定时（UTC） | 北京时间 | 手动参数 |
|---|---|---|---|---|
| `incremental.yml` | 增量 | `0 */6 * * *` | 08:00 / 14:00 / 20:00 / 次日 02:00 | `latestPages`、`uploadMode` |
| `full-sync.yml` | 全量重扫 | `0 3 * * 0`（周日） | 周日 11:00 | `uploadMode` |

   想跑增量就去 `vod-incremental` 点 `Run workflow`，只跑增量；要全量就点 `vod-full-sync`，只跑全量。
3. （可选）仓库 **Settings → Secrets and variables → Actions** 配置以下密钥；不配则用 `config.example.json` 默认值。

| Secret | 说明 |
|---|---|
| `SOURCE_BASE_URL` | 采集站 API 地址（仅覆盖第一源），如 `https://hhzyapi.com/api.php/provide/vod` |
| `SOURCE_KEY` | 源标识（入库后区分采集站，仅覆盖第一源），如 `site_26` |
| `SOURCE_NAME` | 源展示名（仅覆盖第一源），如 `线路 1` |
| `MODE` | `full` 或 `incremental`（workflow 里已写死，一般不用配） |
| `LATEST_PAGES` | 增量模式抓取的最新页数 |
| `UPLOAD_MODE` | 上传通道：`none` / `worker` / `d1-rest` / `turso` |
| `TURSO_DB_URL` | Turso 影片库 HTTP 地址（`--http-url` 输出的 https 地址，turso 通道） |
| `TURSO_DB_AUTH_TOKEN` | Turso 影片库鉴权 token（turso 通道） |
| `D1_ACCOUNT_ID` | Cloudflare 账户 ID（D1 REST 直连用） |
| `D1_DATABASE_ID` | D1 数据库 ID |
| `D1_API_TOKEN` | 带 D1 Write 权限的 API Token |
| `IMPORT_ENDPOINT` | Worker 导入接口地址（worker 通道） |
| `IMPORT_TOKEN` | 导入令牌（与 Worker `ADMIN_KEY` 一致，worker 通道） |
| `IMPORT_BATCH_SIZE` | 每批条数 |
| `LOG_TURSO_DB_URL` | （可选）日志专用库地址；不配则日志写进 `TURSO_DB_URL` 那个库 |
| `LOG_TURSO_DB_AUTH_TOKEN` | （可选）日志专用库 token |

> 定时任务注意：cron 最小粒度 5 分钟，可能排队延迟；私有仓库每月 Actions 分钟数有免费额度；runner 环境每次重置，不保留本地状态。

## 运行日志（两仓/两任务共用一张表）

每次运行结束，脚本把摘要写进数据库的 `sync_runs` 表，而不是只留在各仓库的 Actions 日志里——Actions 日志是按仓库/按 workflow 分开的，翻起来要来回切；`sync_runs` 只要拿到同一套凭证就能读写，多个仓库都往里写也不会串。

```bash
node scripts/logs.mjs              # 最近 20 条（增量+全量混排）
node scripts/logs.mjs --limit 50
node scripts/logs.mjs --job full   # 只看全量
```

字段：`run_id`（GitHub run_id）、`job`（incremental/full）、`trigger`（schedule/workflow_dispatch/local）、`repo`、`records`、`pages_ok/pages_total`、`failures`、`pushed`、`upload_failures`、`status`（ok/partial/failed）、`exit_code`、`sources_json`（每源明细）、`message`（失败摘要）。

三个可选开关：

- `LOG_TO_DB=false` — 关闭落库（只想看 Actions 日志时）。
- `LOG_TURSO_DB_URL` / `LOG_TURSO_DB_AUTH_TOKEN` — 指向一个**独立的日志库**，与影片库彻底隔离。
- `JOB_NAME` / `RUN_TRIGGER` / `RUN_ID` / `RUN_REPO` / `RUN_ACTOR` — 由 workflow 自动注入，本地运行可手动指定。

日志落库失败不会让采集失败，只打一条警告。

## 配置项（config.example.json）

```json
{
  "sources": [
    { "key": "site_26", "name": "线路 1", "baseUrl": "https://hhzyapi.com/api.php/provide/vod" },
    { "key": "site_27", "name": "线路 2", "baseUrl": "https://api.wujinapi.com/api.php/provide/vod" },
    { "key": "site_28", "name": "线路 3", "baseUrl": "https://api.apibdzy.com/api.php/provide/vod" },
    { "key": "site_29", "name": "线路 4", "baseUrl": "https://360zy.com/api.php/provide/vod" }
  ],
  "fetch": {
    "mode": "full",
    "incremental": { "latestPages": 5 },
    "concurrency": 2,
    "retries": 3,
    "retryDelayMs": 2000,
    "pageDelayMs": 800,
    "timeoutMs": 15000,
    "filterAdult": true,
    "includeCategories": [],
    "excludeCategories": []
  },
  "upload": { "mode": "none", "endpoint": "", "token": "", "batchSize": 500 },
  "d1": { "accountId": "", "databaseId": "42c01132-be24-45b8-8979-37893fe3ac91", "apiToken": "" },
  "turso": { "url": "", "authToken": "" },
  "output": { "dir": "out", "jsonl": "vod.jsonl", "sql": "vod.sql", "checkpoint": ".checkpoint.json", "failures": "failures.json", "state": "state.json", "runLog": "run.log" }
}
```

环境变量可覆盖：`SOURCE_BASE_URL` / `SOURCE_KEY` / `SOURCE_NAME` / `MODE` / `LATEST_PAGES` / `UPLOAD_MODE` / `IMPORT_ENDPOINT` / `IMPORT_TOKEN` / `IMPORT_BATCH_SIZE` / `D1_ACCOUNT_ID` / `D1_DATABASE_ID` / `D1_API_TOKEN` / `TURSO_DB_URL` / `TURSO_DB_AUTH_TOKEN` / `FULL_REBUILD`，调试用 `PAGE_LIMIT`。

分类过滤：`includeCategories` 为白名单（非空时只收这些分类）；`excludeCategories` 为黑名单（这些分类一律剔除）；两者同时配置时先过白名单再过黑名单。`filterAdult` 保留原有成人类目剔除。

容错与日志：任一源整源抛错只记该源失败并继续下一源；单页失败记入 `failures.json` 不中断；每次运行把起止时间、耗时、本次条数、各源成功/失败与分类汇总写入 `state.json`，并向 `run.log` 追加一行。

## 去重与刷新机制

去重分三层，逐层兜底：

1. **页级断点**：`.checkpoint.json` 记录每个源已成功抓过的页码（`source_key:page`）。下次全量运行时，已抓过的页直接跳过，只补未完成页；中途中断不重头再来。
2. **条目级断点**：同一份 checkpoint 累积已见过的条目（`source_key:vod_id`）。全量模式用它跨页去重；增量模式用它作为停止边界（见下节）。
3. **数据库 upsert（冲突即更新）**：主表按规范化片名 `name_norm` 唯一——新片插入，已存在片刷新可变字段（封面/分类/年份/地区/备注/演员/导演/简介），片名与归并键不动；源映射按 `(source_key, vod_id)` 唯一——冲突时覆盖最新线路与剧集 JSON。重复推送不会产生新行，跨源同片名归并到同一主记录；已有片的剧集进度会被最新抓取覆盖刷新。

`state.json` 里的 `previous` 字段保留上一次运行的时间与条数，仅作本次与上次的对比参考；真正“下次不重复”靠上面三层保证，而不是靠条数对比。

## 排序探测与增量边界停止

增量模式不写死“抓前 N 页”，而是自动判断源站排序后从最新端往老扫：

1. **方向探测**：拉取首页与末页首条记录，比较更新时间（`vod_time`，缺失时退化用自增 `vod_id`）。首页键更大判为 `desc`（新在前，最新端=首页）；否则判为 `asc`（旧在前，最新端=末页）。探测不到可比键时保守按 `desc` 处理。
2. **从最新端翻页**：按探测出的方向，从最新端页码往最老端依次翻页。
3. **命中历史即停**：每页统计已在历史条目集合里的占比；整页均为已采条目，或连续 `stopConsecutive` 页已采占比 ≥ `stopThreshold`，判定进入历史区域即停止翻页。已采条目仍会 upsert 刷新剧集进度，同时作为边界信号。
4. **保底与上限**：最少抓 `minPages` 页；最多抓 `maxPages` 页（配置为 0 时沿用 `latestPages`/`LATEST_PAGES`），防止无历史首跑扫全库。

相关配置（`config.fetch.incremental`）：

| 项 | 默认 | 含义 |
|---|---|---|
| `latestPages` | 5 | 向后兼容，同时作为 `maxPages` 未配置时的页数上限 |
| `minPages` | 1 | 增量最少翻页数保底 |
| `maxPages` | 0 | 增量最多翻页数上限，0=沿用 `latestPages` |
| `stopThreshold` | 0.6 | 单页已采条目占比达到该值视为命中历史 |
| `stopConsecutive` | 2 | 连续达标多少页后停止翻页 |

## 定时调度（GitHub Actions）

两个 workflow 各自独立，互不引用、互不带动：

- **`incremental.yml`（每 6 小时）**：自动探测排序方向，从最新端扫到上次已采条目即停，补新片并刷新已有片剧集进度。手动触发只跑增量，可填 `latestPages`。
- **`full-sync.yml`（每周日 03:00 UTC，北京 11:00）**：`MODE=full` + `FULL_REBUILD=true` 清掉断点整库重扫一遍，校正漏抓、刷新全部已有片的剧集进度与可变字段，作为兜底。手动触发只跑全量。
- 两者都带 `concurrency` 锁：同一任务不会叠跑，上一轮没结束下一轮排队而不是并发。
- 运行结果都写进 `sync_runs` 表，用 `node scripts/logs.mjs` 一条命令看全部历史。

## 入库字段

### 主表 `vod_items`

| 字段 | 含义 |
|---|---|
| `name` / `name_norm` | 片名 / 规范化片名（唯一归并键） |
| `en` | 拼音英文名 |
| `pic` | 封面图外链 |
| `type_name` / `year` / `area` | 分类 / 年份 / 地区 |
| `remarks` | 更新状态（如「更新至第26集」） |
| `actor` / `director` | 演员 / 导演 |
| `blurb` | 简介 |
| `source_count` | 关联的来源线路数 |
| `synced_at` | 同步时间 |

### 源映射表 `vod_item_sources`

| 字段 | 含义 |
|---|---|
| `item_id` | 指向 `vod_items.id` |
| `source_key` / `source_name` | 来源标识 / 展示名 |
| `vod_id` | 源站影片 ID |
| `play_from` | 线路标识（原始 `$$$` 串） |
| `episodes_json` | 结构化剧集：`[{ from, episodes: [{ name, url }] }]` |
| `synced_at` | 同步时间 |

## 注意事项

- **时效**：片单持续更新，全量快照会陈旧；建议定时跑 `incremental` 重抓最新页覆盖更新。
- **限流与反爬**：并发不宜调过高，按源站承受能力设置；脚本已带 UA、超时、指数退避重试（`retryDelayMs` 基数，逐次 2× 递增）与页间延时（`pageDelayMs`）。仅 429/5xx 与网络错误重试，其余 4xx 直接判定失败；首页连续失败会写入 `failures.json` 后优雅退出。
- **地址会过期**：入库的 m3u8 直链可能失效（`/share/` 分享页已在采集侧剔除）；播放时仍由 Worker 回源或代理兜底。
- **容量**：影片元数据 + 剧集串存 Turso 免费档（约 5GB，读 5 亿行/月、写 1000 万行/月）；全量数万部需提前估算，定时任务以增量为主，避免全量重跑消耗写额度。
