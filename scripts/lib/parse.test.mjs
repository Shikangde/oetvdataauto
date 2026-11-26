/** 解析库轻量自测：node scripts/lib/parse.test.mjs */
import assert from 'node:assert';
import { parseEpisodes, mapVod, isAdult, sqlValue, normalizeName } from './parse.mjs';

// 多线路：$$$ 分隔，集内 # 分隔，集名$地址
const playUrl =
  '第01集$https://a.com/1.m3u8#第02集$https://a.com/2.m3u8$$$' +
  '第01集$https://b.com/1.m3u8#第02集$https://b.com/2.m3u8';
const eps = parseEpisodes(playUrl, 'dytt$$$dyttm3u8');
assert.equal(eps.length, 2, '应解析出 2 条线路');
assert.equal(eps[0].from, 'dytt');
assert.equal(eps[0].episodes.length, 2);
assert.equal(eps[1].episodes[1].url, 'https://b.com/2.m3u8');

// 非 http 地址被丢弃
const eps2 = parseEpisodes('第01集$not-a-url#第02集$https://c.com/2.m3u8', 'x');
assert.equal(eps2[0].episodes.length, 1);

// share 分享页被剔除，只留 http(s) 直链
const eps3 = parseEpisodes(
  '第01集$https://v.com/share/abc#第02集$https://v.com/2.m3u8',
  'x'
);
assert.equal(eps3[0].episodes.length, 1);
assert.equal(eps3[0].episodes[0].url, 'https://v.com/2.m3u8');

// 不可见控制/格式字符（LRM/ZWSP 等）被规范化去除
assert.equal(normalizeName('寅娜\u200e知音'), normalizeName('寅娜知音'));

// 字段映射
const item = {
  vod_id: '85497',
  vod_name: '我和妈妈的长征',
  vod_pic: 'https://img/p.webp',
  type_name: '国产剧',
  vod_year: '2016',
  vod_area: '中国大陆',
  vod_remarks: '更新至第26集',
  vod_en: 'wohemamadechangzheng',
  vod_actor: '童蕾,张桐',
  vod_director: '潘越',
  vod_blurb: '简介文本',
  vod_play_from: 'dytt$$$dyttm3u8',
  vod_play_url: playUrl,
};
const rec = mapVod(item, 'dytt', 'dytt影视');
assert.equal(rec.vod_id, '85497');
assert.equal(rec.name, '我和妈妈的长征');
assert.equal(rec.actor, '童蕾,张桐');
assert.equal(JSON.parse(rec.episodes_json).length, 2);
assert.equal(rec.name_norm, normalizeName('我和妈妈的长征'));
assert.equal(normalizeName('摔跤吧! 爸爸'), normalizeName('摔跤吧，爸爸'));

// 成人过滤
assert.equal(isAdult('伦理片'), true);
assert.equal(isAdult('国产剧'), false);

// SQL 转义
assert.equal(sqlValue("O'Brien"), "'O''Brien'");
assert.equal(sqlValue(null), 'NULL');
assert.equal(sqlValue(''), 'NULL');

console.log('parse.test OK');
