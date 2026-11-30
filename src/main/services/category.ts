import type {
  CategoryBucket,
  CategoryFilter,
  CategoryPage,
  CategorySiteIds,
  CategorySub,
  FieldSupportStatus,
  FilterDimension,
  FilterField,
  Site,
  SiteClass,
  SiteFilterCapability,
  SiteFilterMode,
  SiteSearchResult,
  Vod
} from '@shared/types'
import {
  matchesArea,
  matchesGenre,
  matchesLang,
  matchesVodFilter,
  matchesYear,
  parseNativeFilters,
  toServerAreaParam
} from '@shared/filterMeta'
import { asArray, buildCmsBrowseUrl, buildCmsUrl, isCmsOk } from './cms'
import type { CmsFilterParams } from './cms'
import { fetchText, parseLooseJson } from './http'
import { cmsItemToVod } from './search'
import { getSettings } from './settings'
import { getSites, resolveHeader } from './sites'
import { readStore, writeStore } from './store'

/**
 * 分类浏览与源筛选能力引擎。
 *
 * 1. 把各采集站的分类树归并到固定中文大类 + 子分类（全部展开到叶子 id）；
 * 2. 真实探测并缓存各站点对 area / year / class / lang / by=score / h 的服务端支持情况
 *    —— 不仅检查 HTTP 200，还会与基准页对比 total、vod_id 列表以及返回影片的实际元数据；
 * 3. 发起分类浏览时：对服务端实测支持的条件直接传给接口（全库分页生效），
 *    对服务端不支持的条件诚实走本地结果过滤并明确回传 filterMode / serverApplied / localApplied。
 */

/** 「作品类型」之外的分类，连同它整棵子树一起丢掉 */
const SKIP = /(解说|演员|明星|资讯|新闻|预告|花絮|伦理|福利|写真|片花|榜单)/

const BUCKETS: Array<{ name: string; re: RegExp }> = [
  { name: '电影', re: /电影|影院/ },
  { name: '短剧', re: /短剧|微剧|竖屏/ },
  { name: '纪录片', re: /纪录|记录|纪实/ },
  { name: '动漫', re: /动漫|动画|番剧|漫画|漫剧/ },
  { name: '综艺', re: /综艺|真人秀|脱口秀/ },
  { name: '体育', re: /体育|赛事|足球|篮球|台球/ },
  { name: '少儿', re: /少儿|儿童|亲子|幼教|益智/ },
  { name: '电视剧', re: /电视剧|连续剧|电视|剧集|国产剧|美剧|韩剧|日剧|港剧|台剧|泰剧/ }
]

const ORDER = ['电影', '电视剧', '动漫', '综艺', '纪录片', '短剧', '体育', '少儿']

const LEAF_FOLLOWS_PARENT: Array<{ leaf: RegExp; parent: RegExp; bucket: string }> = [
  { leaf: /^动画片$/, parent: /电影/, bucket: '电影' }
]

const SUBS: Record<string, Array<{ name: string; re: RegExp }>> = {
  电影: [
    { name: '动作', re: /动作/ },
    { name: '喜剧', re: /喜剧/ },
    { name: '爱情', re: /爱情/ },
    { name: '科幻', re: /科幻/ },
    { name: '恐怖', re: /恐怖|惊悚/ },
    { name: '剧情', re: /剧情/ },
    { name: '战争', re: /战争/ },
    { name: '动画', re: /动画|动漫/ }
  ],
  电视剧: [
    { name: '国产', re: /国产|大陆/ },
    { name: '香港', re: /香港|港澳|港剧/ },
    { name: '台湾', re: /台湾|台剧/ },
    { name: '韩国', re: /韩国|韩剧/ },
    { name: '日本', re: /日本|日剧/ },
    { name: '欧美', re: /欧美|美剧/ },
    { name: '泰国', re: /泰国|泰剧/ },
    { name: '海外', re: /海外|其他/ }
  ],
  动漫: [
    { name: '国产', re: /国产|中国/ },
    { name: '日本', re: /日本|日韩/ },
    { name: '欧美', re: /欧美/ },
    { name: '港台', re: /港台/ },
    { name: '海外', re: /海外/ },
    { name: '动画电影', re: /电影/ },
    { name: '动画片', re: /动画片/ }
  ],
  综艺: [
    { name: '大陆', re: /大陆|国产/ },
    { name: '港台', re: /港台/ },
    { name: '日韩', re: /日韩/ },
    { name: '欧美', re: /欧美/ }
  ],
  体育: [
    { name: '足球', re: /足球/ },
    { name: '篮球', re: /篮球/ },
    { name: '网球', re: /网球/ },
    { name: '台球', re: /台球|斯诺克/ },
    { name: '其他', re: /其他|综合/ }
  ],
  短剧: [
    { name: '擦边短剧', re: /擦边/ },
    { name: '古装仙侠', re: /古装|仙侠/ },
    { name: '现代都市', re: /现代|都市/ },
    { name: '穿越年代', re: /穿越|年代/ },
    { name: '言情总裁', re: /言情|总裁/ },
    { name: '重生民国', re: /重生|民国/ },
    { name: '反转爽剧', re: /反转|爽剧/ },
    { name: '脑洞悬疑', re: /脑洞|悬疑/ },
    { name: '短剧', re: /短剧|微剧|竖屏/ }
  ],
  纪录片: [{ name: '纪录片', re: /纪录|记录|纪实/ }]
}

interface ClassCacheEntry {
  at: number
  classes: SiteClass[]
  nativeFilters?: Record<string, FilterDimension[]>
}

interface BaselineSnapshot {
  at: number
  total: number
  ids: string[]
}

interface StoredCapabilityRecord {
  api: string
  filterable: boolean
  cap: SiteFilterCapability
}

const CAP_STORE_NAME = 'filter-caps'
const CLASS_TTL = 10 * 60 * 1000
const CAP_TTL = 24 * 60 * 60 * 1000
const BASELINE_TTL = 15 * 60 * 1000

const classCache = new Map<string, ClassCacheEntry>()
const inflight = new Map<string, Promise<ClassCacheEntry>>()
const baselineCache = new Map<string, BaselineSnapshot>()
const capCache = new Map<string, StoredCapabilityRecord>()
let capLoaded = false

/** 换一次配置源就 +1，挡住旧配置源在飞请求回写缓存 */
let categoryGeneration = 0
/** 分类浏览请求令牌：新筛选发起时，旧任务尽快停止继续派发子请求 */
let browseToken = 0

export function cancelBrowse(): void {
  browseToken++
}

export function clearCategoryCache(): void {
  classCache.clear()
  inflight.clear()
  baselineCache.clear()
  capCache.clear()
  capLoaded = false
  categoryGeneration++
  browseToken++
}

function str(value: unknown): string {
  return value === undefined || value === null ? '' : String(value).trim()
}

async function ensureCapStore(): Promise<void> {
  if (capLoaded) return
  capLoaded = true
  const raw = await readStore<Record<string, StoredCapabilityRecord>>(CAP_STORE_NAME, {})
  if (!raw || typeof raw !== 'object') return
  const now = Date.now()
  for (const [k, rec] of Object.entries(raw)) {
    if (!rec?.cap || !rec.api) continue
    if (now - (rec.cap.probedAt ?? 0) > CAP_TTL) continue
    capCache.set(k, rec)
  }
}

function persistCapStore(): void {
  const out: Record<string, StoredCapabilityRecord> = {}
  for (const [k, v] of capCache) out[k] = v
  writeStore(CAP_STORE_NAME, out)
}

function defaultCapability(site: Site, nativeFilters?: Record<string, FilterDimension[]>): SiteFilterCapability {
  const isCms = site.type === 3 || site.type === 4
  const mergedFilters = mergeFilters(site.filters, nativeFilters)

  if (site.unsupported) {
    return {
      siteKey: site.key,
      siteName: site.name,
      siteType: site.type,
      configFilterable: Boolean(site.filterable),
      probed: true,
      probedAt: Date.now(),
      fields: {
        area: 'unsupported',
        year: 'unsupported',
        class: 'unsupported',
        lang: 'unsupported',
        byScore: 'unsupported',
        hours: 'unsupported'
      },
      nativeFilters: mergedFilters,
      reason: site.unsupported
    }
  }

  if (!isCms) {
    return {
      siteKey: site.key,
      siteName: site.name,
      siteType: site.type,
      configFilterable: Boolean(site.filterable),
      probed: true,
      probedAt: Date.now(),
      fields: {
        area: 'unsupported',
        year: 'unsupported',
        class: 'unsupported',
        lang: 'unsupported',
        byScore: 'unsupported',
        hours: 'unsupported'
      },
      nativeFilters: mergedFilters,
      reason: site.type === 1 ? '网页规则源不支持服务端筛选，仅支持过滤已加载结果' : '该源类型不支持服务端筛选'
    }
  }

  if (!site.filterable) {
    return {
      siteKey: site.key,
      siteName: site.name,
      siteType: site.type,
      configFilterable: false,
      probed: true,
      probedAt: Date.now(),
      fields: {
        area: 'unsupported',
        year: 'unsupported',
        class: 'unsupported',
        lang: 'unsupported',
        byScore: 'unsupported',
        hours: 'unsupported'
      },
      nativeFilters: mergedFilters,
      reason: '站点配置 filterable=0，未开启服务端筛选，仅支持过滤已加载结果'
    }
  }

  return {
    siteKey: site.key,
    siteName: site.name,
    siteType: site.type,
    configFilterable: true,
    probed: false,
    probedAt: 0,
    fields: {
      area: 'unknown',
      year: 'unknown',
      class: 'unknown',
      lang: 'unknown',
      byScore: 'unknown',
      hours: 'unknown'
    },
    nativeFilters: mergedFilters
  }
}

function mergeFilters(
  a?: Record<string, FilterDimension[]>,
  b?: Record<string, FilterDimension[]>
): Record<string, FilterDimension[]> | undefined {
  if (!a && !b) return undefined
  return { ...(a ?? {}), ...(b ?? {}) }
}

function buildCapabilityReason(cap: SiteFilterCapability): string | undefined {
  if (!cap.configFilterable) return '站点配置 filterable=0，仅支持过滤已加载结果'
  if (cap.siteType !== 3 && cap.siteType !== 4) return cap.reason
  if (!cap.probed) return undefined
  const f = cap.fields
  const supported = [
    f.area === 'supported' ? '地区' : '',
    f.year === 'supported' ? '年份' : '',
    f.class === 'supported' ? '题材' : '',
    f.lang === 'supported' ? '语言' : '',
    f.byScore === 'supported' ? '评分排序' : ''
  ].filter(Boolean)
  if (!supported.length) {
    return '实测服务端会忽略地区/年份/题材/语言参数，仅支持过滤已加载结果'
  }
  return undefined
}

async function getOrInitCapability(site: Site): Promise<SiteFilterCapability> {
  await ensureCapStore()
  const cachedClass = classCache.get(site.key)
  const stored = capCache.get(site.key)
  if (
    stored &&
    stored.api === site.api &&
    stored.filterable === Boolean(site.filterable) &&
    Date.now() - stored.cap.probedAt < CAP_TTL
  ) {
    const mergedFilters = mergeFilters(site.filters, cachedClass?.nativeFilters ?? stored.cap.nativeFilters)
    return {
      ...stored.cap,
      siteName: site.name,
      nativeFilters: mergedFilters
    }
  }
  return defaultCapability(site, cachedClass?.nativeFilters)
}

function saveCapability(site: Site, cap: SiteFilterCapability): void {
  const next: SiteFilterCapability = {
    ...cap,
    siteName: site.name,
    reason: buildCapabilityReason(cap) ?? cap.reason
  }
  capCache.set(site.key, {
    api: site.api,
    filterable: Boolean(site.filterable),
    cap: next
  })
  persistCapStore()
}

/** 把 `class` 数组归一化成 {id,name,pid}，缺字段的条目直接丢掉 */
export function normalizeClasses(raw: unknown): SiteClass[] {
  return asArray<Record<string, unknown>>(raw)
    .map((item) => ({
      id: str(item.type_id ?? item.id ?? item.tid),
      name: str(item.type_name ?? item.name ?? item.title),
      pid: str(item.type_pid ?? item.pid ?? '0') || '0'
    }))
    .filter((c) => c.id && c.name)
}

export function leafIds(classes: SiteClass[], rootId: string): string[] {
  const children = classes.filter((c) => c.pid === rootId)
  if (!children.length) return [rootId]
  return children.flatMap((c) => leafIds(classes, c.id))
}

export function bucketOf(name: string): string | null {
  if (!name || SKIP.test(name)) return null
  for (const { name: bucket, re } of BUCKETS) if (re.test(name)) return bucket
  return null
}

export function subOf(bucket: string, leafName: string): string {
  for (const { name, re } of SUBS[bucket] ?? []) if (re.test(leafName)) return name
  return leafName
}

function ancestry(leaf: SiteClass, byId: Map<string, SiteClass>): SiteClass[] {
  const chain: SiteClass[] = []
  let cur: SiteClass | undefined = leaf
  for (let depth = 0; cur && depth < 8; depth++) {
    chain.push(cur)
    if (cur.pid === '0') break
    cur = byId.get(cur.pid)
  }
  return chain
}

interface Leaf {
  id: string
  bucket: string
  sub: string
  order: number
}

function collectLeaves(classes: SiteClass[]): Leaf[] {
  const byId = new Map(classes.map((c) => [c.id, c]))
  const parents = new Set(classes.filter((c) => c.pid !== '0').map((c) => c.pid))
  const leaves: Leaf[] = []

  for (const leaf of classes) {
    if (parents.has(leaf.id)) continue
    const chain = ancestry(leaf, byId)
    if (chain.some((c) => SKIP.test(c.name))) continue

    let bucket = chain.map((c) => bucketOf(c.name)).find((b): b is string => Boolean(b))
    const follow = LEAF_FOLLOWS_PARENT.find(
      (r) => r.leaf.test(leaf.name) && chain.some((c) => r.parent.test(c.name))
    )
    if (follow) bucket = follow.bucket
    if (!bucket) continue

    const sub = subOf(bucket, leaf.name)
    const rules = SUBS[bucket] ?? []
    const at = rules.findIndex((r) => r.name === sub)
    leaves.push({ id: leaf.id, bucket, sub, order: at < 0 ? rules.length : at })
  }
  return leaves
}

async function loadClasses(site: Site): Promise<ClassCacheEntry> {
  const cached = classCache.get(site.key)
  if (cached && Date.now() - cached.at < CLASS_TTL) return cached

  const pending = inflight.get(site.key)
  if (pending) return pending

  const gen = categoryGeneration

  const task = (async (): Promise<ClassCacheEntry> => {
    try {
      const url = buildCmsUrl(site, { ac: 'list' })
      const text = await fetchText(url, { header: await resolveHeader(site, url) })
      const payload = parseLooseJson<Record<string, unknown>>(text)
      if (!isCmsOk(payload)) return { at: Date.now(), classes: [] }
      const classes = normalizeClasses(payload.class)
      const nativeFilters = parseNativeFilters(payload.filters)
      const entry: ClassCacheEntry = { at: Date.now(), classes, nativeFilters }
      if (gen === categoryGeneration) classCache.set(site.key, entry)
      return entry
    } catch {
      return { at: Date.now(), classes: [] }
    } finally {
      inflight.delete(site.key)
    }
  })()

  inflight.set(site.key, task)
  return task
}

/** 汇总各站点的分类，按「大类 → 子分类」归并后返回目录 */
export async function listCategories(): Promise<CategoryBucket[]> {
  const sites = (await getSites()).filter((s) => s.enabled && (s.type === 3 || s.type === 4))
  const trees = await Promise.all(
    sites.map(async (site) => ({ site, classes: (await loadClasses(site)).classes }))
  )

  const grouped = new Map<
    string,
    Map<string, Map<string, { name: string; ids: Set<string>; order: number }>>
  >()

  for (const { site, classes } of trees) {
    for (const leaf of collectLeaves(classes)) {
      const subs = grouped.get(leaf.bucket) ?? new Map()
      grouped.set(leaf.bucket, subs)
      const sitesOfSub = subs.get(leaf.sub) ?? new Map()
      subs.set(leaf.sub, sitesOfSub)
      const entry = sitesOfSub.get(site.key) ?? {
        name: site.name,
        ids: new Set<string>(),
        order: leaf.order
      }
      for (const id of leafIds(classes, leaf.id)) entry.ids.add(id)
      sitesOfSub.set(site.key, entry)
    }
  }

  const buckets: CategoryBucket[] = []
  for (const [bucket, subs] of grouped) {
    const list: Array<CategorySub & { order: number }> = []
    for (const [name, sitesOfSub] of subs) {
      const sitesOf: CategorySiteIds[] = [...sitesOfSub.entries()]
        .filter(([, v]) => v.ids.size)
        .map(([siteKey, v]) => ({ siteKey, siteName: v.name, typeIds: [...v.ids] }))
      if (!sitesOf.length) continue
      list.push({
        name,
        sites: sitesOf,
        order: Math.min(...[...sitesOfSub.values()].map((v) => v.order))
      })
    }
    list.sort((a, b) => a.order - b.order || a.name.localeCompare(b.name, 'zh-CN'))
    if (list.length) buckets.push({ name: bucket, subs: list.map(({ name, sites: s }) => ({ name, sites: s })) })
  }

  const byName = new Map(buckets.map((b) => [b.name, b]))
  const known = ORDER.filter((n) => byName.has(n)).map((n) => byName.get(n)!)
  const rest = buckets
    .filter((b) => !ORDER.includes(b.name))
    .sort((a, b) => a.name.localeCompare(b.name, 'zh-CN'))
  return [...known, ...rest]
}

interface RawCmsFetch {
  ok: boolean
  ms: number
  list: Vod[]
  total: number
  pageCount: number
  error?: string
}

async function fetchCmsPage(
  site: Site,
  typeIds: string[],
  page: number,
  limit: number,
  extra?: CmsFilterParams,
  timeoutOverride?: number
): Promise<RawCmsFetch> {
  const started = Date.now()
  try {
    const url = buildCmsBrowseUrl(site, 'detail', typeIds, page, extra)
    const header = await resolveHeader(site, url)
    const text = await fetchText(url, { header, timeout: timeoutOverride })
    const ms = Date.now() - started
    const payload = parseLooseJson<Record<string, unknown>>(text)
    if (!isCmsOk(payload)) {
      const msg = str(payload?.msg) || '接口返回异常'
      return { ok: false, ms, list: [], total: 0, pageCount: 0, error: `接口返回异常：${msg}` }
    }
    const raw = asArray<Record<string, unknown>>(payload.list)
    const list = raw.slice(0, limit).map((item) => cmsItemToVod(item, site))
    const reportedTotal = Number(payload.total)
    const total = Number.isFinite(reportedTotal) && reportedTotal >= 0 ? reportedTotal : list.length
    const reportedPages = Number(payload.pagecount)
    const pageCount =
      Number.isFinite(reportedPages) && reportedPages > 0
        ? reportedPages
        : list.length
          ? page + 1
          : page
    return { ok: true, ms, list, total, pageCount }
  } catch (err) {
    return { ok: false, ms: Date.now() - started, list: [], total: 0, pageCount: 0, error: (err as Error).message }
  }
}

/**
 * 实证判定一次带参数的请求是否真的在服务端生效。
 * 绝不因为返回 HTTP 200 就当作支持：
 *   1. 必须比基准页发生真实变化（total 不同或返回 vod_id 序列不同）；
 *   2. 对 area / year / class / lang，若返回列表非空，还要求样本条目中至少一半实际匹配该条件
 *      （仅当条目本身带该字段时校验，防止服务端随机返回无关内容或直接忽略参数）。
 */
function verifyServerParamEffect(
  base: BaselineSnapshot,
  probe: RawCmsFetch,
  field: 'area' | 'year' | 'class' | 'lang' | 'byScore' | 'hours',
  value: string
): FieldSupportStatus {
  if (!probe.ok) return 'unsupported'
  const probeIds = probe.list.slice(0, 8).map((v) => v.vod_id)
  const sameTotal = probe.total === base.total
  const sameIds =
    probeIds.length === base.ids.length && probeIds.every((id, i) => id === base.ids[i])

  if (sameTotal && sameIds) {
    // 极少数情况：基准页本身所有条目恰好已经 100% 符合该筛选值，此时无法反证，保守判为 unknown
    return 'unsupported'
  }

  if (field === 'hours' || field === 'byScore') {
    return 'supported'
  }

  // 如果过滤后返回 0 条且基准页本来有内容，说明服务端确实按条件缩小到了 0 条
  if (!probe.list.length) {
    return base.total > 0 || base.ids.length > 0 ? 'supported' : 'unknown'
  }

  const sample = probe.list.slice(0, 6)
  let checked = 0
  let matched = 0
  for (const vod of sample) {
    if (field === 'area') {
      if (!vod.vod_area) continue
      checked++
      if (matchesArea(vod, value)) matched++
    } else if (field === 'year') {
      if (!vod.vod_year) continue
      checked++
      if (matchesYear(vod, value)) matched++
    } else if (field === 'lang') {
      if (!vod.vod_lang) continue
      checked++
      if (matchesLang(vod, value)) matched++
    } else if (field === 'class') {
      if (!vod.vod_class && !vod.type_name) continue
      checked++
      if (matchesGenre(vod, value)) matched++
    }
  }
  if (checked === 0) return 'supported'
  return matched / checked >= 0.5 ? 'supported' : 'unsupported'
}

async function getBaseline(site: Site, typeId: string): Promise<BaselineSnapshot | null> {
  const key = `${site.key}::${typeId}`
  const cached = baselineCache.get(key)
  if (cached && Date.now() - cached.at < BASELINE_TTL) return cached
  const res = await fetchCmsPage(site, [typeId], 1, 20, undefined, 8)
  if (!res.ok) return null
  const snap: BaselineSnapshot = {
    at: Date.now(),
    total: res.total,
    ids: res.list.slice(0, 8).map((v) => v.vod_id)
  }
  baselineCache.set(key, snap)
  return snap
}

/** 对单个 CMS 站点探测指定字段（或全部标准字段）的真实服务端能力 */
async function probeSiteFields(
  site: Site,
  typeId: string,
  targets: Array<'area' | 'year' | 'class' | 'lang' | 'byScore' | 'hours'>,
  values?: Partial<Record<'area' | 'year' | 'class' | 'lang', string>>
): Promise<SiteFilterCapability> {
  const current = await getOrInitCapability(site)
  if (!current.configFilterable || (site.type !== 3 && site.type !== 4) || site.unsupported) {
    saveCapability(site, current)
    return current
  }

  const base = await getBaseline(site, typeId)
  if (!base) return current

  const nextFields = { ...current.fields }
  const probeValues = {
    area: toServerAreaParam(values?.area || '香港'),
    year: /^\d{4}$/.test(values?.year || '') ? (values?.year as string) : '2024',
    class: values?.class || '剧情',
    lang: values?.lang || '粤语'
  }

  await Promise.all(
    targets.map(async (field) => {
      let extra: CmsFilterParams
      let checkVal = ''
      if (field === 'area') {
        extra = { area: probeValues.area }
        checkVal = probeValues.area
      } else if (field === 'year') {
        extra = { year: probeValues.year }
        checkVal = probeValues.year
      } else if (field === 'class') {
        extra = { vodClass: probeValues.class }
        checkVal = probeValues.class
      } else if (field === 'lang') {
        extra = { lang: probeValues.lang }
        checkVal = probeValues.lang
      } else if (field === 'byScore') {
        extra = { by: 'score' }
        checkVal = 'score'
      } else {
        extra = { h: '168' }
        checkVal = '168'
      }
      const res = await fetchCmsPage(site, [typeId], 1, 10, extra, 8)
      nextFields[field] = verifyServerParamEffect(base, res, field, checkVal)
    })
  )

  const allKnown =
    nextFields.area !== 'unknown' &&
    nextFields.year !== 'unknown' &&
    nextFields.class !== 'unknown' &&
    nextFields.lang !== 'unknown'
  const updated: SiteFilterCapability = {
    ...current,
    probed: current.probed || allKnown || targets.length >= 4,
    probedAt: Date.now(),
    fields: nextFields
  }
  saveCapability(site, updated)
  return updated
}

/** 读取当前所有站点的筛选能力画像（不主动发探测请求） */
export async function getFilterCapabilities(): Promise<Record<string, SiteFilterCapability>> {
  const sites = await getSites()
  const out: Record<string, SiteFilterCapability> = {}
  for (const site of sites) {
    out[site.key] = await getOrInitCapability(site)
  }
  return out
}

/**
 * 主动并发探测所有（或指定）启用 CMS 站点的真实服务端筛选能力。
 * 并发上限 4，避免瞬时对站点发起过多请求。
 */
export async function probeFilterCapabilities(
  siteKeys?: string[],
  force = false
): Promise<Record<string, SiteFilterCapability>> {
  const sites = await getSites()
  const targetSet = siteKeys?.length ? new Set(siteKeys) : null
  const targets = sites.filter((s) => s.enabled && (!targetSet || targetSet.has(s.key)))

  let cursor = 0
  const concurrency = Math.min(4, Math.max(1, targets.length))

  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = cursor++
      if (idx >= targets.length) return
      const site = targets[idx]
      const cap = await getOrInitCapability(site)
      if (!force && cap.probed) {
        saveCapability(site, cap)
        continue
      }
      if (!cap.configFilterable || (site.type !== 3 && site.type !== 4) || site.unsupported) {
        saveCapability(site, cap)
        continue
      }
      const { classes } = await loadClasses(site)
      const leaves = collectLeaves(classes)
      const preferred =
        leaves.find((l) => l.bucket === '电影' && l.sub === '动作') ??
        leaves.find((l) => l.bucket === '电影') ??
        leaves[0]
      if (!preferred) continue
      await probeSiteFields(site, preferred.id, ['area', 'year', 'class', 'lang', 'byScore', 'hours'])
    }
  }

  await Promise.all(Array.from({ length: concurrency }, () => worker()))
  return getFilterCapabilities()
}

function fail(site: Site, message: string, ms = 0): SiteSearchResult {
  return { siteKey: site.key, siteName: site.name, ok: false, ms, message, list: [] }
}

interface SitePage {
  result: SiteSearchResult
  pageCount: number
  capability: SiteFilterCapability
}

function activeFieldsOf(filter?: CategoryFilter): FilterField[] {
  if (!filter) return []
  const fields: FilterField[] = []
  if (filter.area) fields.push('area')
  if (filter.year) fields.push('year')
  if (filter.genre) fields.push('class')
  if (filter.lang) fields.push('lang')
  return fields
}

async function browseSite(
  site: Site,
  typeIds: string[],
  page: number,
  limit: number,
  filter?: CategoryFilter
): Promise<SitePage> {
  const started = Date.now()
  const tid = typeIds[0] ?? ''
  let cap = await getOrInitCapability(site)
  const active = activeFieldsOf(filter)

  // 无附加筛选：走最干净的原始请求（同时把第 1 页快照顺手留给后续实证比对）
  if (!active.length && (!filter?.sort || filter.sort === 'default' || filter.sort !== 'score')) {
    const res = await fetchCmsPage(site, typeIds, page, limit)
    if (!res.ok) {
      return {
        result: fail(site, res.error ?? '接口返回异常', res.ms),
        pageCount: 0,
        capability: cap
      }
    }
    if (page === 1 && tid) {
      baselineCache.set(`${site.key}::${tid}`, {
        at: Date.now(),
        total: res.total,
        ids: res.list.slice(0, 8).map((v) => v.vod_id)
      })
    }
    if (!res.list.length) {
      return {
        result: fail(site, '这个分类下没有返回内容', res.ms),
        pageCount: res.pageCount,
        capability: cap
      }
    }
    return {
      result: {
        siteKey: site.key,
        siteName: site.name,
        ok: true,
        ms: res.ms,
        message: `返回 ${res.list.length} 条`,
        list: res.list,
        filterMode: 'none'
      },
      pageCount: res.pageCount,
      capability: cap
    }
  }

  // 有活跃筛选条件时：对尚未探测的涉及字段做按需实证（仅探本次用到的字段，绝不盲传）
  const needProbe: Array<'area' | 'year' | 'class' | 'lang' | 'byScore'> = []
  if (cap.configFilterable && (site.type === 3 || site.type === 4) && !site.unsupported && tid) {
    if (filter?.area && cap.fields.area === 'unknown') needProbe.push('area')
    if (filter?.year && /^\d{4}$/.test(filter.year) && cap.fields.year === 'unknown') needProbe.push('year')
    if (filter?.genre && cap.fields.class === 'unknown') needProbe.push('class')
    if (filter?.lang && cap.fields.lang === 'unknown') needProbe.push('lang')
    if (filter?.sort === 'score' && cap.fields.byScore === 'unknown') needProbe.push('byScore')
  }
  if (needProbe.length && tid) {
    cap = await probeSiteFields(site, tid, needProbe, {
      area: filter?.area,
      year: filter?.year,
      class: filter?.genre,
      lang: filter?.lang
    })
  }

  const extra: CmsFilterParams = {}
  const serverApplied: FilterField[] = []
  const localApplied: FilterField[] = []

  if (filter?.area) {
    if (cap.fields.area === 'supported') {
      extra.area = toServerAreaParam(filter.area)
      serverApplied.push('area')
    } else {
      localApplied.push('area')
    }
  }

  if (filter?.year) {
    // 标准 CMS 服务端 year 参数仅接受具体 4 位年份；区间（如 2010-2019 / 更早）诚实走本地筛选
    if (/^\d{4}$/.test(filter.year) && cap.fields.year === 'supported') {
      extra.year = filter.year
      serverApplied.push('year')
    } else {
      localApplied.push('year')
    }
  }

  if (filter?.genre) {
    if (cap.fields.class === 'supported') {
      extra.vodClass = filter.genre
      serverApplied.push('class')
    } else {
      localApplied.push('class')
    }
  }

  if (filter?.lang) {
    if (cap.fields.lang === 'supported') {
      extra.lang = filter.lang
      serverApplied.push('lang')
    } else {
      localApplied.push('lang')
    }
  }

  if (filter?.sort === 'score') {
    if (cap.fields.byScore === 'supported') {
      extra.by = 'score'
      serverApplied.push('sort')
    } else {
      localApplied.push('sort')
    }
  }

  // 「仅看全库筛选源」模式：若该源对当前筛选维度一个都不支持服务端筛选，直接跳过
  const hasContentFilter = active.length > 0
  if (filter?.serverOnly && hasContentFilter && serverApplied.length === 0) {
    return {
      result: {
        siteKey: site.key,
        siteName: site.name,
        ok: true,
        ms: Date.now() - started,
        message: '不支持当前服务端筛选（已跳过）',
        list: [],
        filterMode: 'skipped',
        serverApplied: [],
        localApplied,
        filterNote: cap.reason ?? '服务端不支持当前筛选条件'
      },
      pageCount: 0,
      capability: cap
    }
  }

  const res = await fetchCmsPage(site, typeIds, page, limit, extra)
  if (!res.ok) {
    return {
      result: {
        ...fail(site, res.error ?? '接口返回异常', res.ms),
        filterMode: serverApplied.length ? (localApplied.length ? 'partial' : 'server') : 'local',
        serverApplied,
        localApplied
      },
      pageCount: 0,
      capability: cap
    }
  }

  // 对未由服务端完成的条件，诚实地在本地对本页已返回结果做过滤
  const localFilter: Pick<CategoryFilter, 'area' | 'year' | 'genre' | 'lang'> = {
    area: localApplied.includes('area') ? filter?.area : undefined,
    year: localApplied.includes('year') ? filter?.year : undefined,
    genre: localApplied.includes('class') ? filter?.genre : undefined,
    lang: localApplied.includes('lang') ? filter?.lang : undefined
  }
  const filteredList =
    localFilter.area || localFilter.year || localFilter.genre || localFilter.lang
      ? res.list.filter((vod) => matchesVodFilter(vod, localFilter))
      : res.list

  const filterMode: SiteFilterMode =
    !serverApplied.length && !localApplied.length
      ? 'none'
      : serverApplied.length && !localApplied.length
        ? 'server'
        : serverApplied.length && localApplied.length
          ? 'partial'
          : 'local'

  const filterNote =
    filterMode === 'server'
      ? '服务端全库筛选'
      : filterMode === 'partial'
        ? '部分条件走服务端，其余仅过滤已加载结果'
        : filterMode === 'local'
          ? cap.reason ?? '仅对已加载结果本地筛选'
          : undefined

  return {
    result: {
      siteKey: site.key,
      siteName: site.name,
      ok: true,
      ms: res.ms,
      message: filteredList.length
        ? `返回 ${filteredList.length} 条`
        : res.list.length
          ? `本页 ${res.list.length} 条中没有命中本地筛选`
          : '该筛选条件下没有匹配内容',
      list: filteredList,
      filterMode,
      serverApplied,
      localApplied,
      filterNote
    },
    pageCount: res.pageCount,
    capability: cap
  }
}

function interleave(lists: Vod[][]): Vod[] {
  const out: Vod[] = []
  const seen = new Set<string>()
  const depth = Math.max(0, ...lists.map((l) => l.length))
  for (let i = 0; i < depth; i++) {
    for (const list of lists) {
      const vod = list[i]
      if (!vod || seen.has(vod.vod_id)) continue
      seen.add(vod.vod_id)
      out.push(vod)
    }
  }
  return out
}

/**
 * 打开某个大类（可选子分类 + 多维筛选）的一页。
 */
export async function browseCategory(
  bucket: string,
  sub = '',
  page = 1,
  filter?: CategoryFilter
): Promise<CategoryPage> {
  const myToken = page <= 1 ? ++browseToken : browseToken
  const categories = await listCategories()
  const target = categories.find((c) => c.name === bucket)
  if (!target) throw new Error(`没有找到「${bucket}」这个分类`)

  const picked = sub ? target.subs.filter((s) => s.name === sub) : target.subs
  if (!picked.length) throw new Error(`「${bucket}」下没有「${sub}」这个子分类`)

  const limit = 30
  const all = await getSites()
  const byKey = new Map(all.map((s) => [s.key, s]))

  interface Job {
    siteKey: string
    siteName: string
    site: Site
    ids: string[]
  }
  const jobs: Job[] = []
  for (const s of picked) {
    for (const entry of s.sites) {
      if (filter?.siteKey && entry.siteKey !== filter.siteKey) continue
      const site = byKey.get(entry.siteKey)
      if (site) jobs.push({ siteKey: entry.siteKey, siteName: entry.siteName, site, ids: entry.typeIds })
    }
  }

  if (!jobs.length) {
    return {
      page,
      pageCount: page,
      bucket,
      sub,
      results: [],
      filters: filter,
      capabilities: await getFilterCapabilities(),
      filterSummary: {
        serverSites: [],
        partialSites: [],
        localSites: [],
        skippedSites: [],
        activeFields: activeFieldsOf(filter)
      }
    }
  }

  const settings = await getSettings()
  const concurrency = Math.max(1, Math.min(32, settings.concurrency ?? 8))
  const pages: Array<SitePage | undefined> = new Array(jobs.length)
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      if (page <= 1 && myToken !== browseToken) return
      const index = cursor++
      if (index >= jobs.length) return
      const job = jobs[index]
      pages[index] = await browseSite(job.site, job.ids, page, limit, filter)
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()))

  const perSite = new Map<string, { siteName: string; results: SiteSearchResult[] }>()
  const capabilities: Record<string, SiteFilterCapability> = {}

  for (let i = 0; i < jobs.length; i++) {
    const p = pages[i]
    if (!p) continue
    capabilities[jobs[i].siteKey] = p.capability
    const slot = perSite.get(jobs[i].siteKey) ?? { siteName: jobs[i].siteName, results: [] }
    slot.results.push(p.result)
    perSite.set(jobs[i].siteKey, slot)
  }

  const results: SiteSearchResult[] = []
  const siteDepth: number[] = []
  const serverSites: string[] = []
  const partialSites: string[] = []
  const localSites: string[] = []
  const skippedSites: string[] = []
  const hasFilter = activeFieldsOf(filter).length > 0 || filter?.sort === 'score'

  for (const [siteKey, slot] of perSite) {
    const ok = slot.results.filter((r) => r.ok)
    const sampleMeta = slot.results[0]
    const mode = sampleMeta?.filterMode ?? 'none'
    if (hasFilter) {
      if (mode === 'server') serverSites.push(slot.siteName)
      else if (mode === 'partial') partialSites.push(slot.siteName)
      else if (mode === 'local') localSites.push(slot.siteName)
      else if (mode === 'skipped') skippedSites.push(slot.siteName)
    }

    const list = interleave(ok.map((r) => r.list)).slice(0, limit)
    if (!list.length) {
      const failed = slot.results.find((r) => !r.ok)
      if (failed) {
        results.push(failed)
      } else {
        // 有筛选条件但 0 命中不是站点挂了，保持 ok:true 并保留清晰文案和 filterMode
        results.push({
          siteKey,
          siteName: slot.siteName,
          ok: hasFilter,
          ms: Math.max(0, ...slot.results.map((r) => r.ms)),
          message: sampleMeta?.message ?? '这个分类下没有返回内容',
          list: [],
          filterMode: mode,
          serverApplied: sampleMeta?.serverApplied,
          localApplied: sampleMeta?.localApplied,
          filterNote: sampleMeta?.filterNote
        })
      }
      continue
    }

    const depths = jobs
      .map((job, i) => (job.siteKey === siteKey ? (pages[i]?.pageCount ?? 0) : 0))
      .filter((n) => n > 0)
    if (depths.length) siteDepth.push(Math.min(...depths))
    results.push({
      siteKey,
      siteName: slot.siteName,
      ok: true,
      ms: Math.max(...slot.results.map((r) => r.ms)),
      message: `返回 ${list.length} 条`,
      list,
      filterMode: mode,
      serverApplied: sampleMeta?.serverApplied,
      localApplied: sampleMeta?.localApplied,
      filterNote: sampleMeta?.filterNote
    })
  }

  const pageCount = Math.max(page, ...siteDepth)
  return {
    page,
    pageCount,
    bucket,
    sub,
    results,
    filters: filter,
    capabilities,
    filterSummary: {
      serverSites,
      partialSites,
      localSites,
      skippedSites,
      activeFields: activeFieldsOf(filter)
    }
  }
}
