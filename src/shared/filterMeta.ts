import type { BrowseSort, CategoryFilter, FilterDimension, FilterOption, Vod } from './types'

/**
 * 影片元数据归一化、筛选匹配与排序纯函数。
 *
 * 主进程（服务端结果实证 + 本地兜底过滤）与渲染进程（搜索结果过滤 + 分类选项提取）共用，
 * 保证两端对地区、年份、语言、题材、评分的判定规则完全一致。
 */

const UNKNOWN_TEXT_RE = /^(未知|暂无|无|未分类|null|undefined|none|n\/a|-+|0+)$/i

/** 常见地区别名归一，同时保证词形与苹果CMS服务端 substring 匹配兼容 */
const AREA_ALIAS: Array<[RegExp, string]> = [
  [/^(中国大陆|大陆|内地|中国内地|国产|中国)$/, '大陆'],
  [/^(中国香港|香港|港台|粤港)$/, '香港'],
  [/^(中国台湾|台湾|台剧)$/, '台湾'],
  [/^(美国|欧美|美剧|usa|us)$/i, '美国'],
  [/^(日本|日剧|日漫|jp|japan)$/i, '日本'],
  [/^(韩国|韩剧|kr|korea)$/i, '韩国'],
  [/^(英国|uk|britain)$/i, '英国'],
  [/^(法国|france)$/i, '法国'],
  [/^(德国|germany)$/i, '德国'],
  [/^(印度|india)$/i, '印度'],
  [/^(泰国|泰剧|thailand)$/i, '泰国'],
  [/^(新加坡|singapore)$/i, '新加坡'],
  [/^(马来西亚|malaysia)$/i, '马来西亚'],
  [/^(加拿大|canada)$/i, '加拿大'],
  [/^(澳大利亚|澳洲|australia)$/i, '澳大利亚'],
  [/^(西班牙|spain)$/i, '西班牙'],
  [/^(意大利|italy)$/i, '意大利'],
  [/^(俄罗斯|苏联|russia)$/i, '俄罗斯']
]

/** 常见语言别名归一 */
const LANG_ALIAS: Array<[RegExp, string]> = [
  [/^(汉语普通话|普通话|国语|中文|华语|汉语|国语配音|中文字幕|中字)$/, '国语'],
  [/^(粤语|广东话|香港粤语|粤语配音)$/, '粤语'],
  [/^(闽南语|台语)$/, '闽南语'],
  [/^(英语|英文|english)$/i, '英语'],
  [/^(日语|日文|japanese)$/i, '日语'],
  [/^(韩语|朝鲜语|韩文|korean)$/i, '韩语'],
  [/^(法语|法文|french)$/i, '法语'],
  [/^(德语|德文|german)$/i, '德语'],
  [/^(西班牙语|西语|spanish)$/i, '西班牙语'],
  [/^(俄语|俄文|russian)$/i, '俄语'],
  [/^(泰语|泰文|thai)$/i, '泰语'],
  [/^(印地语|印度语|hindi)$/i, '印地语'],
  [/^(意大利语|italian)$/i, '意大利语']
]

/** 清洗单个元信息碎片；遇到未知/占位/纯符号时返回空串 */
export function cleanToken(raw: string | undefined | null): string {
  const s = (raw ?? '').trim().replace(/^[,，/、|;；\s]+|[,，/、|;；\s]+$/g, '')
  if (!s || UNKNOWN_TEXT_RE.test(s)) return ''
  return s
}

/** 按常见分隔符拆成不重复的清洗后词元 */
function splitMeta(raw: string | undefined | null): string[] {
  const text = (raw ?? '').trim()
  if (!text) return []
  const parts = text
    .split(/[,，/、|;；\s]+/)
    .map((p) => cleanToken(p))
    .filter(Boolean)
  return Array.from(new Set(parts))
}

export function normalizeArea(raw: string | undefined | null): string {
  const token = cleanToken(raw)
  if (!token) return ''
  for (const [re, target] of AREA_ALIAS) {
    if (re.test(token)) return target
  }
  // 形如「中国香港」未精确命中时尽量保留干净名
  if (token.includes('香港')) return '香港'
  if (token.includes('台湾')) return '台湾'
  if (token.includes('大陆') || token.includes('内地')) return '大陆'
  return token.length <= 12 ? token : ''
}

/** 拆分并归一化一条影片的地区列表（如「中国香港 / 中国大陆」→ ['香港', '大陆']） */
export function parseAreas(raw: string | undefined | null): string[] {
  const out = new Set<string>()
  for (const part of splitMeta(raw)) {
    // 某些源写成「港台」时既属于香港也常见于台湾检索；这里保留「香港」或规范名
    if (part === '港台') {
      out.add('香港')
      out.add('台湾')
      continue
    }
    const norm = normalizeArea(part)
    if (norm) out.add(norm)
  }
  return [...out]
}

/** 转为适合传给苹果 CMS 服务端 `area=` 的规范词（实测「香港」能匹配「香港」与「中国香港」） */
export function toServerAreaParam(area: string): string {
  const norm = normalizeArea(area)
  return norm || area.trim()
}

export function normalizeYear(raw: string | undefined | null): string {
  const text = cleanToken(raw)
  if (!text) return ''
  const match = text.match(/\b(19\d{2}|20\d{2})\b/)
  if (!match) return ''
  const year = Number(match[1])
  const maxYear = new Date().getFullYear() + 2
  if (year < 1900 || year > maxYear) return ''
  return String(year)
}

export function normalizeLang(raw: string | undefined | null): string {
  const token = cleanToken(raw)
  if (!token) return ''
  for (const [re, target] of LANG_ALIAS) {
    if (re.test(token)) return target
  }
  if (token.includes('粤语')) return '粤语'
  if (token.includes('国语') || token.includes('普通话')) return '国语'
  if (token.includes('英语')) return '英语'
  if (token.includes('日语')) return '日语'
  if (token.includes('韩语')) return '韩语'
  // 截断的脏词如「英」「菲」丢掉
  if (token.length < 2 || token.length > 10) return ''
  return token
}

export function parseLangs(raw: string | undefined | null): string[] {
  const out = new Set<string>()
  for (const part of splitMeta(raw)) {
    const norm = normalizeLang(part)
    if (norm) out.add(norm)
  }
  return [...out]
}

/** 拆分影片题材/类型标签（结合 vod_class 与 type_name，去掉冗余「片」后缀脏项与解说类噪声） */
export function parseGenres(vodClass?: string | null, typeName?: string | null): string[] {
  const out = new Set<string>()
  for (const part of splitMeta(vodClass)) {
    if (part.length < 2 || part.length > 10) continue
    if (/^\d+$/.test(part)) continue
    out.add(part)
  }
  const t = cleanToken(typeName)
  if (t && t.length >= 2 && t.length <= 10 && !/^\d+$/.test(t)) {
    out.add(t)
  }
  return [...out]
}

/**
 * 解析有效评分：只在 (0, 10] 区间内返回数值；0 / 0.0 / 缺失 / 非法均返回 null。
 * 这样界面与排序都不会把「未知」错当成 0 分或错误文本。
 */
export function parseScore(raw: string | number | undefined | null): number | null {
  if (raw === undefined || raw === null || raw === '') return null
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0 || n > 10) return null
  return Math.round(n * 10) / 10
}

/** 解析 vod_time 为毫秒时间戳，无法解析时返回 0 */
export function parseVodTime(raw: string | undefined | null): number {
  const s = (raw ?? '').trim()
  if (!s) return 0
  // 兼容「2026-11-29 11:20:19」与 ISO 字符串
  const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}/.test(s) ? s.replace(' ', 'T') : s
  const ts = Date.parse(normalized)
  return Number.isFinite(ts) ? ts : 0
}

export function matchesArea(vod: Pick<Vod, 'vod_area'>, targetArea: string): boolean {
  if (!targetArea) return true
  const want = normalizeArea(targetArea) || targetArea.trim()
  const areas = parseAreas(vod.vod_area)
  if (areas.includes(want)) return true
  // 兜底：部分接口把地区写得很细（如「香港/台湾」），做一次宽松包含判断
  const raw = (vod.vod_area ?? '').trim()
  return Boolean(raw && raw.includes(want))
}

export function matchesYear(vod: Pick<Vod, 'vod_year'>, targetYear: string): boolean {
  if (!targetYear) return true
  const y = normalizeYear(vod.vod_year)
  if (!y) return false
  const n = Number(y)
  if (/^\d{4}$/.test(targetYear)) return y === targetYear
  const range = targetYear.match(/^(\d{4})-(\d{4})$/)
  if (range) {
    const lo = Number(range[1])
    const hi = Number(range[2])
    return n >= lo && n <= hi
  }
  if (targetYear === '更早') return n < 2010
  return y === targetYear
}

export function matchesLang(vod: Pick<Vod, 'vod_lang'>, targetLang: string): boolean {
  if (!targetLang) return true
  const want = normalizeLang(targetLang) || targetLang.trim()
  const langs = parseLangs(vod.vod_lang)
  if (langs.includes(want)) return true
  const raw = (vod.vod_lang ?? '').trim()
  return Boolean(raw && raw.includes(want))
}

export function matchesGenre(
  vod: Pick<Vod, 'vod_class' | 'type_name'>,
  targetGenre: string
): boolean {
  if (!targetGenre) return true
  const want = targetGenre.trim()
  const genres = parseGenres(vod.vod_class, vod.type_name)
  if (genres.some((g) => g === want || g.includes(want) || want.includes(g))) return true
  return false
}

export function matchesVodFilter(
  vod: Pick<Vod, 'vod_area' | 'vod_year' | 'vod_lang' | 'vod_class' | 'type_name'>,
  filter: Pick<CategoryFilter, 'area' | 'year' | 'lang' | 'genre'>
): boolean {
  if (filter.area && !matchesArea(vod, filter.area)) return false
  if (filter.year && !matchesYear(vod, filter.year)) return false
  if (filter.lang && !matchesLang(vod, filter.lang)) return false
  if (filter.genre && !matchesGenre(vod, filter.genre)) return false
  return true
}

export interface FacetOption {
  value: string
  label: string
  count: number
}

export interface ExtractedFacets {
  areas: FacetOption[]
  years: FacetOption[]
  genres: FacetOption[]
  langs: FacetOption[]
  /** 各个维度缺失字段的条数，便于界面向用户解释 */
  missing: {
    area: number
    year: number
    genre: number
    lang: number
  }
}

/** 从一批真实影片元数据里统计真实可用的筛选项（按频次排序，年份按倒序） */
export function extractMetadataFacets(vods: Vod[]): ExtractedFacets {
  const areaCount = new Map<string, number>()
  const yearCount = new Map<string, number>()
  const genreCount = new Map<string, number>()
  const langCount = new Map<string, number>()
  const missing = { area: 0, year: 0, genre: 0, lang: 0 }

  for (const v of vods) {
    const areas = parseAreas(v.vod_area)
    if (!areas.length) missing.area++
    for (const a of areas) areaCount.set(a, (areaCount.get(a) ?? 0) + 1)

    const year = normalizeYear(v.vod_year)
    if (!year) missing.year++
    else yearCount.set(year, (yearCount.get(year) ?? 0) + 1)

    const genres = parseGenres(v.vod_class, v.type_name)
    if (!genres.length) missing.genre++
    for (const g of genres) genreCount.set(g, (genreCount.get(g) ?? 0) + 1)

    const langs = parseLangs(v.vod_lang)
    if (!langs.length) missing.lang++
    for (const l of langs) langCount.set(l, (langCount.get(l) ?? 0) + 1)
  }

  const byCount = (map: Map<string, number>): FacetOption[] =>
    [...map.entries()]
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0], 'zh-CN'))
      .map(([value, count]) => ({ value, label: value, count }))

  const years: FacetOption[] = [...yearCount.entries()]
    .sort((a, b) => Number(b[0]) - Number(a[0]))
    .map(([value, count]) => ({ value, label: value, count }))

  return {
    areas: byCount(areaCount),
    years,
    genres: byCount(genreCount),
    langs: byCount(langCount),
    missing
  }
}

/** 对影片列表按指定排序规则排序（缺失评分/年份/时间一律沉底，绝不排成 NaN） */
export function sortVodsBy<T extends Vod & { allSiteKeys?: string[] }>(
  list: T[],
  sort: BrowseSort
): T[] {
  if (sort === 'default') return list
  const copy = [...list]
  copy.sort((a, b) => {
    if (sort === 'time') {
      const ta = parseVodTime(a.vod_time)
      const tb = parseVodTime(b.vod_time)
      if (ta !== tb) return tb - ta
      const ya = Number(normalizeYear(a.vod_year) || 0)
      const yb = Number(normalizeYear(b.vod_year) || 0)
      if (ya !== yb) return yb - ya
    } else if (sort === 'score') {
      const sa = parseScore(a.vod_score) ?? -1
      const sb = parseScore(b.vod_score) ?? -1
      if (sa !== sb) return sb - sa
    } else if (sort === 'year') {
      const ya = Number(normalizeYear(a.vod_year) || 0)
      const yb = Number(normalizeYear(b.vod_year) || 0)
      if (ya !== yb) return yb - ya
      const sa = parseScore(a.vod_score) ?? -1
      const sb = parseScore(b.vod_score) ?? -1
      if (sa !== sb) return sb - sa
    } else if (sort === 'sources') {
      const na = a.allSiteKeys?.length ?? 1
      const nb = b.allSiteKeys?.length ?? 1
      if (na !== nb) return nb - na
      const sa = parseScore(a.vod_score) ?? -1
      const sb = parseScore(b.vod_score) ?? -1
      if (sa !== sb) return sb - sa
    }
    return a.vod_name.localeCompare(b.vod_name, 'zh-CN')
  })
  return copy
}

/**
 * 解析 TVBox / MacCMS 标准的 `filters` 字典，归一化成 Record<typeId, FilterDimension[]>。
 * 兼容常见格式：
 *   { "1": [ { key: "area", name: "地区", value: [{ n: "香港", v: "香港" }] } ] }
 */
export function parseNativeFilters(raw: unknown): Record<string, FilterDimension[]> | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const out: Record<string, FilterDimension[]> = {}
  for (const [typeId, dimsRaw] of Object.entries(raw as Record<string, unknown>)) {
    if (!Array.isArray(dimsRaw)) continue
    const dims: FilterDimension[] = []
    for (const item of dimsRaw) {
      if (!item || typeof item !== 'object') continue
      const d = item as Record<string, unknown>
      const key = String(d.key ?? d.id ?? '').trim()
      const name = String(d.name ?? d.title ?? key).trim()
      const rawVals = Array.isArray(d.value) ? d.value : Array.isArray(d.values) ? d.values : []
      if (!key || !rawVals.length) continue
      const values: FilterOption[] = []
      const seen = new Set<string>()
      for (const rv of rawVals) {
        let label = ''
        let value = ''
        if (typeof rv === 'string' || typeof rv === 'number') {
          label = String(rv).trim()
          value = label
        } else if (rv && typeof rv === 'object') {
          const o = rv as Record<string, unknown>
          label = String(o.n ?? o.label ?? o.name ?? o.v ?? o.value ?? '').trim()
          value = String(o.v ?? o.value ?? o.n ?? o.label ?? '').trim()
        }
        if (!label || !value || label === '全部' || value === '全部') continue
        if (seen.has(value)) continue
        seen.add(value)
        values.push({ label, value })
      }
      if (values.length) dims.push({ key, name, values })
    }
    if (dims.length) out[String(typeId)] = dims
  }
  return Object.keys(out).length ? out : undefined
}

/** 判断一个筛选对象里是否包含除「空」之外的实际筛选条件 */
export function hasActiveCategoryFilter(filter?: CategoryFilter): boolean {
  if (!filter) return false
  return Boolean(
    filter.siteKey ||
      filter.area ||
      filter.year ||
      filter.genre ||
      filter.lang ||
      filter.serverOnly ||
      (filter.sort && filter.sort !== 'default')
  )
}

/** 生成稳定的筛选条件指纹（用于缓存键和预取键，防止不同条件串页） */
export function filterSignature(filter?: CategoryFilter): string {
  if (!filter) return ''
  return [
    filter.siteKey ?? '',
    filter.area ?? '',
    filter.year ?? '',
    filter.genre ?? '',
    filter.lang ?? '',
    filter.sort ?? 'default',
    filter.serverOnly ? '1' : '0'
  ].join('|')
}

/** 实测在标准苹果 CMS 采集站中高频且有效的服务端规范地区词（仅当存在支持服务端 area 的源时作补充） */
export const SERVER_COMMON_AREAS: string[] = [
  '大陆',
  '香港',
  '台湾',
  '美国',
  '韩国',
  '日本',
  '英国',
  '法国',
  '泰国',
  '印度',
  '新加坡'
]

/** 生成近 15 年的规范年份选项（仅当存在支持服务端 year 的源时作补充） */
export function serverCommonYears(): string[] {
  const cur = new Date().getFullYear()
  const out: string[] = []
  for (let y = cur; y >= cur - 14; y--) out.push(String(y))
  return out
}

/** 实测在支持服务端 lang 的苹果 CMS 源中常见有效语言词 */
export const SERVER_COMMON_LANGS: string[] = ['国语', '粤语', '英语', '日语', '韩语']
