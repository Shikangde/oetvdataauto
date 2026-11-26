/**
 * 采集站记录解析：字段映射、剧集线路拆分、成人内容过滤。
 * 口径与 Worker 侧 cms-parser 保持一致。
 */

const ADULT_KEYWORDS = [
  '伦理片', '福利', '倫理片', '福利片', '日本伦理', '日本福利', '日本福利片', '日本伦理片',
  '擦边短剧', '擦边', '韩国伦理', '里番动漫', '门事件', '萝莉少女', '制服诱惑', '国产传媒',
  'cosplay', '黑丝诱惑', '无码', '日本无码', '有码', '日本有码', 'SWAG',
  '网红主播', '色情片', '同性片', '福利视频', '无码高清', '有码高清', '91视频', '自拍偷拍',
  'mini传媒',
];

export function isAdult(typeName) {
  if (!typeName) return false;
  return ADULT_KEYWORDS.some((k) => typeName.includes(k));
}

function str(v) {
  if (v == null) return '';
  return String(v).trim();
}

/** 去掉 HTML 标签，还原常见实体，用于入库文本字段清洗。 */
function cleanText(v) {
  let s = str(v);
  s = s.replace(/<[^>]+>/g, '');
  s = s
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
  return s.trim();
}

/**
 * 解析 vod_play_url 多线路剧集。
 * 线路间用 `$$$` 分隔，线路内每集用 `#` 分隔，集内 `集名$地址`。
 * 返回 [{ from, episodes: [{ name, url }] }]，只保留 http(s) 直链，剔除 /share/ 分享页。
 */
export function parseEpisodes(playUrl, playFrom) {
  if (!playUrl) return [];
  const groups = String(playUrl).split('$$$');
  const froms = String(playFrom || '').split('$$$');
  return groups
    .map((group, gi) => {
      const episodes = group
        .split('#')
        .map((ep) => {
          const parts = ep.split('$');
          const name = parts[0] || '';
          const url = parts[1] || '';
          const ok = /^https?:\/\//.test(url) && !/\/share\//.test(url);
          return ok ? { name, url } : null;
        })
        .filter(Boolean);
      return { from: froms[gi] || `line${gi + 1}`, episodes };
    })
    .filter((g) => g.episodes.length > 0);
}

/** 片名规范化：小写并去除空白、标点、符号及不可见控制/格式字符，作为跨源归并键。 */
export function normalizeName(name) {
  return String(name || '').toLowerCase().replace(/[\s\p{P}\p{S}\p{C}]+/gu, '');
}

/** 把采集站原始记录映射为入库结构。 */
export function mapVod(item, sourceKey, sourceName) {
  const name = cleanText(item.vod_name);
  return {
    source_key: sourceKey,
    source_name: sourceName,
    vod_id: str(item.vod_id),
    name,
    name_norm: normalizeName(name),
    pic: cleanText(item.vod_pic) || null,
    type_name: cleanText(item.type_name),
    year: cleanText(item.vod_year),
    area: cleanText(item.vod_area),
    remarks: cleanText(item.vod_remarks),
    en: cleanText(item.vod_en),
    actor: cleanText(item.vod_actor),
    director: cleanText(item.vod_director),
    blurb: cleanText(item.vod_blurb) || cleanText(item.vod_content),
    play_from: str(item.vod_play_from),
    episodes_json: JSON.stringify(parseEpisodes(item.vod_play_url, item.vod_play_from)),
  };
}

/** SQL 字符串转义：单引号翻倍，NULL 原样返回。 */
export function sqlValue(v) {
  if (v == null || v === '') return 'NULL';
  return `'${String(v).replace(/'/g, "''")}'`;
}
