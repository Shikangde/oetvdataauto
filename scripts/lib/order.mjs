/**
 * 采集接口排序方向探测与增量边界判定纯函数（可独立单测，不耦合网络层）。
 */

/**
 * 提取单条记录的排序键：优先更新时间（vod_time/time/vod_last/last），退化自增 vod_id。
 * @returns {{ kind: 'time'|'id'|'none', value: string|number|null }}
 */
export function orderKey(item) {
  const t = item?.vod_time || item?.time || item?.vod_last || item?.last || '';
  if (t) return { kind: 'time', value: String(t) };
  const id = Number(item?.vod_id);
  if (Number.isFinite(id)) return { kind: 'id', value: id };
  return { kind: 'none', value: null };
}

/**
 * 比较首页与末页首条记录，判定排序方向。
 * desc=新在前（最新端=首页）；asc=旧在前（最新端=末页）。
 * @param {object} first 首页响应（含 list）
 * @param {object} last 末页响应（含 list）
 * @param {number} pagecount 总页数
 */
export function compareOrder(first, last, pagecount) {
  const fallback = { order: 'desc', latestPage: 1, oldestPage: pagecount, basis: 'fallback' };
  const a = (first?.list || [])[0];
  const b = (last?.list || [])[0];
  if (!a || !b) return fallback;
  const ka = orderKey(a);
  const kb = orderKey(b);
  if (ka.kind === 'none' || kb.kind === 'none' || ka.kind !== kb.kind) return fallback;
  const desc = ka.value >= kb.value; // 首页键更大 => 新片在前
  return desc
    ? { order: 'desc', latestPage: 1, oldestPage: pagecount, basis: ka.kind }
    : { order: 'asc', latestPage: pagecount, oldestPage: 1, basis: ka.kind };
}

/**
 * 单页命中历史条目后，判断是否满足增量停止条件。
 * @param {{ hit:number, total:number, okPages:number, consecHit:number, minPages:number, threshold:number, consecutive:number }} p
 * @returns {{ stop:boolean, reason:string, consecHit:number }}
 */
export function evalStop({ hit, total, okPages, consecHit, minPages, threshold, consecutive }) {
  if (total <= 0) return { stop: false, reason: '', consecHit };
  const ratio = hit / total;
  const nextConsec = ratio >= threshold ? consecHit + 1 : 0;
  const reachedMin = okPages >= minPages;
  if (reachedMin && hit === total) {
    return { stop: true, reason: '整页均为已采条目', consecHit: nextConsec };
  }
  if (reachedMin && nextConsec >= consecutive) {
    return { stop: true, reason: `连续 ${nextConsec} 页已采占比≥${threshold}`, consecHit: nextConsec };
  }
  return { stop: false, reason: '', consecHit: nextConsec };
}
