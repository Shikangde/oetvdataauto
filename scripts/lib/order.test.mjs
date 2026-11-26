/** 排序探测与增量边界判定自测：node scripts/lib/order.test.mjs */
import assert from 'node:assert';
import { compareOrder, evalStop, orderKey } from './order.mjs';

const PC = 4266;

// 1. desc：首页时间新、末页时间旧 => 新在前，最新端=首页
const desc = compareOrder(
  { list: [{ vod_id: '12266', vod_time: '2026-11-26 21:26:07' }] },
  { list: [{ vod_id: '20', vod_time: '2025-01-20 16:40:01' }] },
  PC
);
assert.equal(desc.order, 'desc');
assert.equal(desc.latestPage, 1);
assert.equal(desc.basis, 'time');

// 2. asc：首页时间旧、末页时间新 => 旧在前，最新端=末页
const asc = compareOrder(
  { list: [{ vod_id: '20', vod_time: '2025-01-20 16:40:01' }] },
  { list: [{ vod_id: '12266', vod_time: '2026-11-26 21:26:07' }] },
  PC
);
assert.equal(asc.order, 'asc');
assert.equal(asc.latestPage, PC);
assert.equal(asc.basis, 'time');

// 3. 时间缺失退化 vod_id（id 大视为新）
const byId = compareOrder(
  { list: [{ vod_id: '900' }] },
  { list: [{ vod_id: '10' }] },
  PC
);
assert.equal(byId.order, 'desc');
assert.equal(byId.basis, 'id');

// 4. 不可比键 => 保守 fallback desc
const fb = compareOrder(
  { list: [{ vod_id: '1' }] },
  null,
  PC
);
assert.equal(fb.order, 'desc');
assert.equal(fb.basis, 'fallback');

// 5. 排序键提取：时间优先，无时间退 id，都无可比
assert.equal(orderKey({ vod_time: '2026-01-01 00:00:00' }).kind, 'time');
assert.equal(orderKey({ vod_id: '42' }).kind, 'id');
assert.equal(orderKey({}).kind, 'none');

const base = { minPages: 1, threshold: 0.6, consecutive: 2 };

// 6. 首跑无历史命中 => 不停止，连续计数归 0
let r = evalStop({ hit: 0, total: 20, okPages: 1, consecHit: 0, ...base });
assert.equal(r.stop, false);
assert.equal(r.consecHit, 0);

// 7. 整页均为已采 => 停止
r = evalStop({ hit: 20, total: 20, okPages: 1, consecHit: 0, ...base });
assert.equal(r.stop, true);
assert.match(r.reason, /整页/);

// 8. 单页达标但未连续 => 不停止，连续计 1；第二页再达标 => 停止
r = evalStop({ hit: 14, total: 20, okPages: 1, consecHit: 0, ...base });
assert.equal(r.stop, false);
assert.equal(r.consecHit, 1);
r = evalStop({ hit: 13, total: 20, okPages: 2, consecHit: 1, ...base });
assert.equal(r.stop, true);
assert.match(r.reason, /连续 2 页/);

// 9. 未达保底页数：即使整页已采也不停止
r = evalStop({ hit: 20, total: 20, okPages: 0, consecHit: 0, ...base });
assert.equal(r.stop, false);

// 10. 空页不停止
r = evalStop({ hit: 0, total: 0, okPages: 1, consecHit: 0, ...base });
assert.equal(r.stop, false);

console.log('order.test OK');
