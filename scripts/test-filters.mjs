/**
 * 筛选元数据、归一化、排序、TVBox native filters 解析与服务端实证逻辑单元测试。
 * 运行：node --test scripts/test-filters.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  cleanToken,
  extractMetadataFacets,
  filterSignature,
  hasActiveCategoryFilter,
  matchesArea,
  matchesGenre,
  matchesLang,
  matchesVodFilter,
  matchesYear,
  normalizeArea,
  normalizeLang,
  normalizeYear,
  parseAreas,
  parseGenres,
  parseLangs,
  parseNativeFilters,
  parseScore,
  parseVodTime,
  sortVodsBy,
  toServerAreaParam
} from '../src/shared/filterMeta.ts'

const mkVod = (overrides = {}) => ({
  vod_id: '1',
  vod_name: '测试影片',
  vod_pic: '',
  vod_remarks: 'HD',
  vod_year: '',
  vod_area: '',
  vod_lang: undefined,
  vod_class: undefined,
  vod_time: undefined,
  vod_actor: '',
  vod_director: '',
  type_name: '动作片',
  vod_score: '',
  siteKey: 'ffzy',
  siteName: '非凡资源',
  sourceId: 's1',
  ...overrides
})

test('地区归一化、拆词与缺失值处理', () => {
  assert.deepEqual(parseAreas('中国香港 / 中国大陆'), ['香港', '大陆'])
  assert.deepEqual(parseAreas('中国台湾'), ['台湾'])
  assert.deepEqual(parseAreas('港台'), ['香港', '台湾'])
  assert.equal(normalizeArea('中国内地'), '大陆')
  assert.equal(normalizeArea('未知'), '')
  assert.equal(normalizeArea('暂无'), '')
  assert.equal(cleanToken('---'), '')
  assert.equal(toServerAreaParam('中国香港'), '香港')
  assert.equal(matchesArea(mkVod({ vod_area: '中国香港 / 中国大陆' }), '香港'), true)
  assert.equal(matchesArea(mkVod({ vod_area: '' }), '香港'), false)
})

test('年份归一化、区间匹配与异常值拦截', () => {
  assert.equal(normalizeYear('2024'), '2024')
  assert.equal(normalizeYear('2024年'), '2024')
  assert.equal(normalizeYear('0'), '')
  assert.equal(normalizeYear('未知'), '')
  assert.equal(normalizeYear('1800'), '')
  assert.equal(matchesYear(mkVod({ vod_year: '2024' }), '2024'), true)
  assert.equal(matchesYear(mkVod({ vod_year: '2016' }), '2010-2019'), true)
  assert.equal(matchesYear(mkVod({ vod_year: '2005' }), '更早'), true)
  assert.equal(matchesYear(mkVod({ vod_year: '' }), '2024'), false)
})

test('语言、题材与评分解析（不把未知/0分当有效评分）', () => {
  assert.deepEqual(parseLangs('汉语普通话,粤语,英'), ['国语', '粤语'])
  assert.equal(normalizeLang('普通话'), '国语')
  assert.equal(matchesLang(mkVod({ vod_lang: '粤语,汉语普通话' }), '粤语'), true)
  assert.deepEqual(parseGenres('剧情,动作,犯罪', '动作片'), ['剧情', '动作', '犯罪', '动作片'])
  assert.equal(matchesGenre(mkVod({ vod_class: '动作,犯罪', type_name: '动作片' }), '犯罪'), true)

  assert.equal(parseScore('7.2'), 7.2)
  assert.equal(parseScore('0.0'), null)
  assert.equal(parseScore('0'), null)
  assert.equal(parseScore(''), null)
  assert.equal(parseScore('暂无'), null)
  assert.equal(parseScore('99'), null)
})

test('组合过滤与动态元数据选项统计', () => {
  const list = [
    mkVod({ vod_id: '1', vod_name: '误判', vod_area: '中国香港 / 中国大陆', vod_year: '2024', vod_lang: '粤语', vod_class: '剧情,动作,犯罪', vod_score: '7.2', vod_time: '2026-11-29 10:00:00' }),
    mkVod({ vod_id: '2', vod_name: '美国动作片', vod_area: '美国', vod_year: '2025', vod_lang: '英语', vod_class: '动作,科幻', vod_score: '0.0', vod_time: '2026-11-28 10:00:00' }),
    mkVod({ vod_id: '3', vod_name: '无元信息片', vod_area: '', vod_year: '', vod_lang: undefined, vod_class: undefined, vod_score: '', vod_time: '' })
  ]

  const hits = list.filter((v) => matchesVodFilter(v, { area: '香港', year: '2024', genre: '犯罪', lang: '粤语' }))
  assert.deepEqual(hits.map((v) => v.vod_name), ['误判'])

  const facets = extractMetadataFacets(list)
  assert.equal(facets.missing.area, 1)
  assert.equal(facets.missing.year, 1)
  assert.equal(facets.missing.lang, 1)
  assert.deepEqual(facets.years.map((y) => y.value), ['2025', '2024'])
  assert.ok(facets.areas.some((a) => a.value === '香港' && a.count === 1))
  assert.ok(facets.langs.some((l) => l.value === '粤语' && l.count === 1))
})

test('排序：缺失评分/年份/时间沉底不产生异常', () => {
  const items = [
    { ...mkVod({ vod_id: '1', vod_name: '无分片', vod_score: '', vod_year: '2020', vod_time: '' }), allSiteKeys: ['a'] },
    { ...mkVod({ vod_id: '2', vod_name: '高分片', vod_score: '8.5', vod_year: '2022', vod_time: '2026-11-29 12:00:00' }), allSiteKeys: ['a', 'b', 'c'] },
    { ...mkVod({ vod_id: '3', vod_name: '中分新片', vod_score: '6.8', vod_year: '2026', vod_time: '2026-11-29 18:00:00' }), allSiteKeys: ['a', 'b'] }
  ]
  assert.deepEqual(sortVodsBy(items, 'score').map((v) => v.vod_name), ['高分片', '中分新片', '无分片'])
  assert.deepEqual(sortVodsBy(items, 'year').map((v) => v.vod_name), ['中分新片', '高分片', '无分片'])
  assert.deepEqual(sortVodsBy(items, 'sources').map((v) => v.vod_name), ['高分片', '中分新片', '无分片'])
  assert.deepEqual(sortVodsBy(items, 'time').map((v) => v.vod_name), ['中分新片', '高分片', '无分片'])
  assert.ok(parseVodTime('2026-11-29 18:00:00') > parseVodTime('2026-11-29 12:00:00'))
})

test('解析 TVBox 原生 filters 格式与筛选签名', () => {
  const parsed = parseNativeFilters({
    '1': [
      {
        key: 'area',
        name: '地区',
        value: [
          { n: '全部', v: '' },
          { n: '香港', v: '香港' },
          { n: '美国', v: '美国' }
        ]
      }
    ]
  })
  assert.ok(parsed)
  assert.equal(parsed['1'].length, 1)
  assert.deepEqual(parsed['1'][0].values, [
    { label: '香港', value: '香港' },
    { label: '美国', value: '美国' }
  ])
  assert.equal(hasActiveCategoryFilter({ sort: 'default' }), false)
  assert.equal(hasActiveCategoryFilter({ area: '香港', sort: 'default' }), true)
  assert.notEqual(
    filterSignature({ area: '香港', year: '2024', sort: 'default' }),
    filterSignature({ area: '美国', year: '2024', sort: 'default' })
  )
})
