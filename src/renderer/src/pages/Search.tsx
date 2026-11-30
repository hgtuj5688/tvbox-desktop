import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useSearchParams } from 'react-router-dom'
import { EmptyState } from '@/components/EmptyState'
import { VodCard } from '@/components/VodCard'
import { Icon } from '@/components/icons'
import { mergeResults, useApp } from '@/store/useApp'
import { normalizeName } from '@/utils/normalize'
import {
  extractMetadataFacets,
  filterSignature,
  hasActiveCategoryFilter,
  matchesVodFilter,
  SERVER_COMMON_AREAS,
  SERVER_COMMON_LANGS,
  serverCommonYears,
  sortVodsBy
} from '@shared/filterMeta'
import type {
  BrowseSort,
  CategoryBucket,
  CategoryFilter,
  FilterDimension,
  SiteFilterCapability
} from '@shared/types'

interface PostSearchFilter {
  siteKey: string | null
  area: string
  year: string
  genre: string
  lang: string
  sort: BrowseSort
}

const emptyPostFilter = (): PostSearchFilter => ({
  siteKey: null,
  area: '',
  year: '',
  genre: '',
  lang: '',
  sort: 'default'
})

const SORT_LABELS: Record<BrowseSort, string> = {
  default: '最新（全库默认）',
  time: '更新时间（仅已加载）',
  score: '评分高（仅已加载）',
  year: '年份新（仅已加载）',
  sources: '片源多（仅已加载）'
}

const SEARCH_SORT_LABELS: Record<BrowseSort, string> = {
  default: '相关度（默认）',
  score: '评分高（已返回）',
  year: '年份新（已返回）',
  sources: '片源多（已返回）',
  time: '更新时间（已返回）'
}

export function Search(): JSX.Element {
  const [params, setParams] = useSearchParams()
  const sites = useApp((s) => s.sites)
  const settings = useApp((s) => s.settings)
  // 细粒度订阅：search/browse 每次进度都会整体换新对象，整对象订阅会让
  // 无关字段变化也触发整页重渲染。这里只订阅真正用到的字段（均为原始值或
  // store 内稳定引用），再在渲染期组装成局部对象供下方逻辑复用。
  const searchWd = useApp((s) => s.search.wd)
  const searchRunning = useApp((s) => s.search.running)
  const searchTotal = useApp((s) => s.search.total)
  const searchDone = useApp((s) => s.search.done)
  const searchScope = useApp((s) => s.search.scope)
  const searchResultsRaw = useApp((s) => s.search.results)
  const runSearch = useApp((s) => s.runSearch)
  const clearSearch = useApp((s) => s.clearSearch)
  const categories = useApp((s) => s.categories)
  const categoriesLoading = useApp((s) => s.categoriesLoading)
  const loadCategories = useApp((s) => s.loadCategories)
  const capabilities = useApp((s) => s.capabilities)
  const probingCapabilities = useApp((s) => s.probingCapabilities)
  const probeCapabilities = useApp((s) => s.probeCapabilities)
  const browseResults = useApp((s) => s.browse.results)
  const browseBucket = useApp((s) => s.browse.bucket)
  const browseSub = useApp((s) => s.browse.sub)
  const browseFilter = useApp((s) => s.browse.filter)
  const browsePage = useApp((s) => s.browse.page)
  const browsePageCount = useApp((s) => s.browse.pageCount)
  const browseRunning = useApp((s) => s.browse.running)
  const browseLoadingMore = useApp((s) => s.browse.loadingMore)
  const browseError = useApp((s) => s.browse.error)
  const browseCategory = useApp((s) => s.browseCategory)
  const updateBrowseFilter = useApp((s) => s.updateBrowseFilter)
  const resetBrowseFilter = useApp((s) => s.resetBrowseFilter)
  const browseMore = useApp((s) => s.browseMore)
  const clearBrowse = useApp((s) => s.clearBrowse)
  const filterCommentary = useApp((s) => s.settings?.filterCommentary ?? true)
  const updateSettings = useApp((s) => s.updateSettings)

  const wdParam = params.get('wd') ?? ''

  // 搜索前限定片源范围（空数组 = 全部可用片源）
  const [preSearchSites, setPreSearchSites] = useState<string[]>([])
  // 搜索后过滤已返回结果的条件
  const [postFilter, setPostFilter] = useState<PostSearchFilter>(emptyPostFilter)
  // 展开更多筛选选项（例如题材较多时）
  const [showAllGenres, setShowAllGenres] = useState(false)

  /** 已经发起过的关键词，避免 URL 变化重复触发 */
  const lastRun = useRef('')

  const usable = useMemo(
    () => sites.filter((s) => s.enabled && s.searchable && !s.unsupported),
    [sites]
  )

  // 站点变化时清理失效的预选片源
  useEffect(() => {
    const valid = new Set(usable.map((s) => s.key))
    setPreSearchSites((prev) => {
      const next = prev.filter((k) => valid.has(k))
      return next.length === prev.length ? prev : next
    })
  }, [usable])

  // 顶部搜索框进来时自动开搜；没有关键词时进分类目录
  useEffect(() => {
    if (!wdParam || !usable.length) return
    if (lastRun.current === wdParam) return
    lastRun.current = wdParam
    setPostFilter(emptyPostFilter())
    void runSearch(wdParam, preSearchSites.length ? preSearchSites : undefined)
  }, [wdParam, usable.length, runSearch, preSearchSites])

  // 目录是懒加载的：第一次进没有关键词的页面时拉一次，之后复用
  useEffect(() => {
    if (wdParam) return
    if (categories.length || categoriesLoading) return
    void loadCategories()
  }, [wdParam, categories.length, categoriesLoading, loadCategories])

  // 从「搜索结果」切回「分类目录」时把上一次的搜索结果收掉
  const hadWd = useRef('')
  useEffect(() => {
    const previous = hadWd.current
    hadWd.current = wdParam
    if (wdParam || !previous) return
    lastRun.current = ''
    clearSearch()
    setPostFilter(emptyPostFilter())
  }, [wdParam, clearSearch])

  // ---------- 搜索进度节流上屏 ----------
  // 站点进度回调可能非常密集，每条都触发 mergeResults 全量重算 + 海报墙更新。
  // 这里把运行中的结果按 ~200ms 节流合并上屏；搜索结束 / 清空 / 换关键词
  // （results 归零）时立即 flush，保证最终结果完整、不残留旧关键词内容。
  const [searchResults, setSearchResults] = useState(searchResultsRaw)
  const latestResultsRef = useRef(searchResultsRaw)
  latestResultsRef.current = searchResultsRaw
  const flushTimerRef = useRef<number | null>(null)

  useEffect(() => {
    if (!searchRunning || searchResultsRaw.length === 0) {
      if (flushTimerRef.current !== null) {
        window.clearTimeout(flushTimerRef.current)
        flushTimerRef.current = null
      }
      setSearchResults(searchResultsRaw)
      return
    }
    if (flushTimerRef.current === null) {
      flushTimerRef.current = window.setTimeout(() => {
        flushTimerRef.current = null
        setSearchResults(latestResultsRef.current)
      }, 200)
    }
  }, [searchResultsRaw, searchRunning])

  useEffect(
    () => () => {
      if (flushTimerRef.current !== null) window.clearTimeout(flushTimerRef.current)
    },
    []
  )

  // 渲染期组装的局部视图对象（非订阅），下方逻辑与 JSX 保持原样复用
  const search = {
    wd: searchWd,
    running: searchRunning,
    total: searchTotal,
    done: searchDone,
    scope: searchScope,
    results: searchResults
  }
  const browse = {
    results: browseResults,
    bucket: browseBucket,
    sub: browseSub,
    filter: browseFilter,
    page: browsePage,
    pageCount: browsePageCount,
    running: browseRunning,
    loadingMore: browseLoadingMore,
    error: browseError
  }

  const isBrowsing = !wdParam
  const source = isBrowsing ? browse.results : search.results

  // 分类浏览翻页时保住已上屏卡片顺序；任一筛选条件或排序变化都重建名次表
  const orderRef = useRef<{ key: string; map: Map<string, number>; seq: number }>({
    key: '',
    map: new Map(),
    seq: 0
  })
  const orderKey = `${browse.bucket}::${browse.sub}::${filterSignature(browse.filter)}`
  const browseSort = browse.filter.sort ?? 'default'
  const previousOrder =
    isBrowsing && browseSort === 'default' && browse.page > 1 && orderRef.current.key === orderKey
      ? orderRef.current.map
      : undefined

  const { merged, hidden } = useMemo(
    () =>
      mergeResults(source, {
        keyword: isBrowsing ? '' : search.wd,
        filterCommentary,
        previousOrder
      }),
    [source, isBrowsing, search.wd, filterCommentary, previousOrder]
  )

  useEffect(() => {
    const order = orderRef.current
    if (order.key !== orderKey || browse.page <= 1) {
      order.key = orderKey
      order.map = new Map()
      order.seq = 0
    }
    for (const v of merged) {
      const k = normalizeName(v.vod_name)
      if (!order.map.has(k)) order.map.set(k, order.seq++)
    }
  }, [merged, orderKey, browse.page])

  // 从已返回的合并结果中提取真实可用的元数据选项（用于分类浏览和搜索后置过滤）
  const facets = useMemo(() => extractMetadataFacets(merged), [merged])

  // 最终展示的列表
  const visible = useMemo(() => {
    if (isBrowsing) {
      return sortVodsBy(merged, browseSort)
    }
    const filtered = merged.filter((v) => {
      if (postFilter.siteKey && !v.allSiteKeys.includes(postFilter.siteKey)) return false
      return matchesVodFilter(v, {
        area: postFilter.area || undefined,
        year: postFilter.year || undefined,
        genre: postFilter.genre || undefined,
        lang: postFilter.lang || undefined
      })
    })
    return sortVodsBy(filtered, postFilter.sort)
  }, [isBrowsing, merged, browseSort, postFilter])

  const okSites = source.filter((r) => r.ok && r.filterMode !== 'skipped')
  const failedSites = source.filter((r) => !r.ok)
  const hitCount = okSites.reduce((sum, r) => sum + r.list.length, 0)

  // ---------- 海报墙分批上屏 ----------
  // 分类浏览翻页累积后可能有数百张卡。先渲染前 60 张保证首帧快，之后每帧
  // 追加 60 张直到补齐；不改变列表顺序与「向下滚动自动加载」的哨兵逻辑。
  const RENDER_BATCH = 60
  const [renderLimit, setRenderLimit] = useState(RENDER_BATCH)
  useEffect(() => {
    if (renderLimit >= visible.length) return
    const id = requestAnimationFrame(() =>
      setRenderLimit((n) => Math.min(n + RENDER_BATCH, visible.length))
    )
    return () => cancelAnimationFrame(id)
  }, [renderLimit, visible.length])
  const rendered = renderLimit >= visible.length ? visible : visible.slice(0, renderLimit)

  function clearResults(): void {
    lastRun.current = ''
    clearSearch()
    clearBrowse()
    setPostFilter(emptyPostFilter())
    setParams({}, { replace: true })
  }

  function rerunWithScope(nextSites: string[]): void {
    setPreSearchSites(nextSites)
    if (!wdParam) return
    setPostFilter(emptyPostFilter())
    void runSearch(wdParam, nextSites.length ? nextSites : undefined)
  }

  const busy = isBrowsing ? browse.running : search.running
  const progressTotal = search.total || (search.scope.length || usable.length)

  // ---------- 向下滚动自动加载 ----------
  const sentinelRef = useRef<HTMLDivElement | null>(null)
  const [atBottom, setAtBottom] = useState(false)
  const sentinelVisible = isBrowsing && Boolean(browse.bucket) && !browse.running
  const canLoadMore =
    sentinelVisible && !browse.error && browse.page < browse.pageCount && !busy

  useEffect(() => {
    const el = sentinelRef.current
    if (!el) return
    const io = new IntersectionObserver(
      (entries) => setAtBottom(entries.some((e) => e.isIntersecting)),
      { rootMargin: '500px 0px' }
    )
    io.observe(el)
    return () => io.disconnect()
  }, [sentinelVisible, browse.bucket, browse.sub, orderKey])

  useEffect(() => {
    if (!atBottom || !canLoadMore || browse.loadingMore) return
    void browseMore()
  }, [atBottom, canLoadMore, browse.loadingMore, browse.page, browseMore])

  // 检查是否需要显示「按所选片源重搜」提示
  const scopeDirty = useMemo(() => {
    if (isBrowsing) return false
    const a = [...preSearchSites].sort().join(',')
    const b = [...search.scope].sort().join(',')
    return a !== b
  }, [isBrowsing, preSearchSites, search.scope])

  const hasPostFilters = Boolean(
    postFilter.siteKey ||
      postFilter.area ||
      postFilter.year ||
      postFilter.genre ||
      postFilter.lang ||
      postFilter.sort !== 'default'
  )

  const savedMemory = settings?.browseMemory
  const canRestoreMemory = useMemo(() => {
    if (!isBrowsing || browse.bucket || !savedMemory?.bucket) return false
    return categories.some((c) => c.name === savedMemory.bucket)
  }, [isBrowsing, browse.bucket, savedMemory, categories])

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="page-title">{isBrowsing ? '分类浏览' : '聚合搜索'}</div>
          <div className="page-sub">
            {isBrowsing ? (
              <BrowseSub visibleCount={visible.length} />
            ) : (
              <>
                「{search.wd}」· 搜索范围：
                {search.scope.length ? `${search.scope.length} 个指定片源` : `全部 ${progressTotal} 个片源`} ·{' '}
                {okSites.length}/{progressTotal} 有响应 · 命中 {hitCount} 条 · 合并后 {merged.length} 部
                {hasPostFilters ? ` · 筛选后 ${visible.length} 部` : ''}
                {hidden ? ` · 已挡掉 ${hidden} 条解说` : ''}
              </>
            )}
          </div>
        </div>
        <div className="page-actions">
          {search.running ? (
            <span className="text-3 fs-13 hstack" style={{ gap: 8 }}>
              <span className="spin" />
              正在搜索 {search.done}/{progressTotal}
            </span>
          ) : null}
          {isBrowsing ? (
            <button
              type="button"
              className="btn btn-sm"
              disabled={probingCapabilities}
              title="向各启用片源实测地区/年份/题材/语言/排序是否真正走服务端筛选"
              onClick={() => void probeCapabilities(undefined, true)}
            >
              {probingCapabilities ? <span className="spin" /> : <Icon name="filter" size={13} />}{' '}
              检测源筛选能力
            </button>
          ) : null}
          {!isBrowsing || browse.bucket ? (
            <button type="button" className="btn btn-sm" onClick={clearResults}>
              清空结果
            </button>
          ) : null}
          <button
            type="button"
            className={`chip ${filterCommentary ? 'active' : ''}`}
            title="隐藏「XX解说 / 一口气看完」这类和正片同名的二创短片"
            onClick={() => void updateSettings({ filterCommentary: !filterCommentary })}
          >
            <Icon name="filter" size={13} /> 过滤解说
            {hidden ? <span className="chip-count">{hidden}</span> : null}
          </button>
        </div>
      </div>

      {!usable.length ? (
        <EmptyState
          icon={<Icon name="screen-off" size={26} />}
          title="没有可用的影视源"
          desc="先到「影视源」页启用几个苹果CMS或网页规则类型的站点。需要 Spider 的站点在桌面端无法运行，会自动跳过。"
          actions={
            <Link className="btn btn-primary" to="/sites">
              前往影视源
            </Link>
          }
        />
      ) : null}

      {/* ---------- 分类浏览：恢复上次筛选快捷条（绝不隐式生效，点击才恢复） ---------- */}
      {usable.length && canRestoreMemory && savedMemory ? (
        <div className="memory-bar">
          <span className="text-2 fs-12">
            上次筛选记录：
            <b>
              {[
                savedMemory.bucket,
                savedMemory.sub || '全部',
                savedMemory.area,
                savedMemory.year,
                savedMemory.genre,
                savedMemory.lang
              ]
                .filter(Boolean)
                .join(' → ')}
            </b>
          </span>
          <button
            type="button"
            className="btn btn-sm btn-primary"
            onClick={() =>
              void browseCategory(savedMemory.bucket ?? '', savedMemory.sub ?? '', {
                siteKey: savedMemory.siteKey,
                area: savedMemory.area,
                year: savedMemory.year,
                genre: savedMemory.genre,
                lang: savedMemory.lang,
                sort: savedMemory.sort ?? 'default',
                serverOnly: savedMemory.serverOnly
              })
            }
          >
            恢复上次筛选
          </button>
        </div>
      ) : null}

      {/* ---------- 分类浏览：大类卡片 ---------- */}
      {usable.length && isBrowsing ? (
        <CategoryBar
          categories={categories}
          loading={categoriesLoading}
          active={browse.bucket}
          onPick={(name) => {
            const bucket = categories.find((c) => c.name === name)
            // 切大类时重置附加筛选，避免跨大类残留无效条件
            void browseCategory(name, bucket && bucket.subs.length > 1 ? bucket.subs[0].name : '', {
              sort: 'default'
            })
          }}
        />
      ) : null}

      {/* ---------- 分类浏览：完整筛选栏（子分类 / 片源 / 地区 / 年份 / 题材 / 语言 / 排序） ---------- */}
      {usable.length && isBrowsing && browse.bucket ? (
        <BrowseFilterPanel
          categories={categories}
          capabilities={capabilities}
          facets={facets}
          showAllGenres={showAllGenres}
          onToggleAllGenres={() => setShowAllGenres((v) => !v)}
          onUpdateFilter={(patch) => void updateBrowseFilter(patch)}
          onResetFilter={() => void resetBrowseFilter()}
        />
      ) : null}

      {/* ---------- 搜索模式：明确区分「搜索前限定片源」与「搜索后筛选已返回结果」 ---------- */}
      {usable.length && !isBrowsing ? (
        <div className="search-filter-stack">
          {/* 阶段 1：搜索前限定片源 */}
          <div className="filter-panel">
            <div className="filter-panel-head">
              <div className="filter-panel-title">
                <span>搜索前 · 限定片源</span>
                <span className="filter-scope-badge scope-server">影响实际请求源</span>
              </div>
              <div className="filter-panel-actions">
                {scopeDirty ? (
                  <button
                    type="button"
                    className="btn btn-sm btn-primary"
                    disabled={search.running}
                    onClick={() => rerunWithScope(preSearchSites)}
                  >
                    按所选片源重搜
                  </button>
                ) : null}
                {preSearchSites.length ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    disabled={search.running}
                    onClick={() => rerunWithScope([])}
                  >
                    恢复全部片源
                  </button>
                ) : null}
              </div>
            </div>
            <div className="filter-row">
              <span className="filter-label">搜索范围</span>
              <div className="chips">
                <button
                  type="button"
                  className={`chip ${preSearchSites.length === 0 ? 'active' : ''}`}
                  onClick={() => {
                    if (preSearchSites.length === 0) return
                    rerunWithScope([])
                  }}
                >
                  全部可用片源
                  <span className="chip-count">{usable.length}</span>
                </button>
                {usable.map((s) => {
                  const picked = preSearchSites.includes(s.key)
                  return (
                    <button
                      key={s.key}
                      type="button"
                      className={`chip ${picked ? 'active' : ''}`}
                      title={picked ? '再次点击取消勾选' : '勾选后点击「按所选片源重搜」，或双击仅搜此源'}
                      onClick={() => {
                        setPreSearchSites((prev) =>
                          prev.includes(s.key) ? prev.filter((k) => k !== s.key) : [...prev, s.key]
                        )
                      }}
                      onDoubleClick={() => rerunWithScope([s.key])}
                    >
                      {s.name}
                    </button>
                  )
                })}
              </div>
            </div>
          </div>

          {/* 阶段 2：搜索后筛选已返回结果 */}
          <div className="filter-panel">
            <div className="filter-panel-head">
              <div className="filter-panel-title">
                <span>搜索后 · 筛选已返回结果</span>
                <span className="filter-scope-badge scope-local">
                  仅过滤当前已返回的 {merged.length} 部影片
                </span>
              </div>
              <div className="filter-panel-actions">
                {hasPostFilters ? (
                  <button
                    type="button"
                    className="btn btn-sm"
                    onClick={() => setPostFilter(emptyPostFilter())}
                  >
                    一键清空筛选
                  </button>
                ) : null}
              </div>
            </div>

            {/* 片源结果过滤（保留 .chips 以兼容原有自检选择器） */}
            <div className="filter-row">
              <span className="filter-label">片源</span>
              <div className="chips">
                <button
                  type="button"
                  className={`chip ${postFilter.siteKey === null ? 'active' : ''}`}
                  onClick={() => setPostFilter((f) => ({ ...f, siteKey: null }))}
                >
                  全部站点
                  <span className="chip-count">{merged.length}</span>
                </button>
                {source.map((r) => (
                  <button
                    key={r.siteKey}
                    type="button"
                    className={`chip ${postFilter.siteKey === r.siteKey ? 'active' : ''}`}
                    onClick={() =>
                      setPostFilter((f) => ({
                        ...f,
                        siteKey: f.siteKey === r.siteKey ? null : r.siteKey
                      }))
                    }
                    title={r.ok ? `用时 ${r.ms}ms` : r.message}
                  >
                    <span className={`dot ${r.ok && r.list.length ? 'ok' : r.ok ? '' : 'bad'}`} />
                    {r.siteName}
                    <span className="chip-count">{r.list.length}</span>
                  </button>
                ))}
              </div>
            </div>

            {/* 类型 / 题材（严格来自实际返回结果） */}
            {facets.genres.length > 0 ? (
              <div className="filter-row">
                <span className="filter-label">类型</span>
                <div className="chips">
                  <button
                    type="button"
                    className={`chip ${!postFilter.genre ? 'active' : ''}`}
                    onClick={() => setPostFilter((f) => ({ ...f, genre: '' }))}
                  >
                    全部
                  </button>
                  {facets.genres.slice(0, 16).map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={`chip ${postFilter.genre === opt.value ? 'active' : ''}`}
                      onClick={() =>
                        setPostFilter((f) => ({
                          ...f,
                          genre: f.genre === opt.value ? '' : opt.value
                        }))
                      }
                    >
                      {opt.label}
                      <span className="chip-count">{opt.count}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {/* 地区（严格来自实际返回结果） */}
            {facets.areas.length > 0 ? (
              <div className="filter-row">
                <span className="filter-label">地区</span>
                <div className="chips">
                  <button
                    type="button"
                    className={`chip ${!postFilter.area ? 'active' : ''}`}
                    onClick={() => setPostFilter((f) => ({ ...f, area: '' }))}
                  >
                    全部
                  </button>
                  {facets.areas.slice(0, 14).map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={`chip ${postFilter.area === opt.value ? 'active' : ''}`}
                      onClick={() =>
                        setPostFilter((f) => ({
                          ...f,
                          area: f.area === opt.value ? '' : opt.value
                        }))
                      }
                    >
                      {opt.label}
                      <span className="chip-count">{opt.count}</span>
                    </button>
                  ))}
                  {facets.missing.area > 0 ? (
                    <span className="filter-hint">另有 {facets.missing.area} 部未标地区</span>
                  ) : null}
                </div>
              </div>
            ) : null}

            {/* 年份（严格来自实际返回结果） */}
            {facets.years.length > 0 ? (
              <div className="filter-row">
                <span className="filter-label">年份</span>
                <div className="chips">
                  <button
                    type="button"
                    className={`chip ${!postFilter.year ? 'active' : ''}`}
                    onClick={() => setPostFilter((f) => ({ ...f, year: '' }))}
                  >
                    全部
                  </button>
                  {facets.years.slice(0, 16).map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={`chip ${postFilter.year === opt.value ? 'active' : ''}`}
                      onClick={() =>
                        setPostFilter((f) => ({
                          ...f,
                          year: f.year === opt.value ? '' : opt.value
                        }))
                      }
                    >
                      {opt.label}
                      <span className="chip-count">{opt.count}</span>
                    </button>
                  ))}
                  {facets.missing.year > 0 ? (
                    <span className="filter-hint">另有 {facets.missing.year} 部未标年份</span>
                  ) : null}
                </div>
              </div>
            ) : null}

            {/* 语言（仅当返回结果含语言元数据时显示） */}
            {facets.langs.length > 0 ? (
              <div className="filter-row">
                <span className="filter-label">语言</span>
                <div className="chips">
                  <button
                    type="button"
                    className={`chip ${!postFilter.lang ? 'active' : ''}`}
                    onClick={() => setPostFilter((f) => ({ ...f, lang: '' }))}
                  >
                    全部
                  </button>
                  {facets.langs.slice(0, 12).map((opt) => (
                    <button
                      key={opt.value}
                      type="button"
                      className={`chip ${postFilter.lang === opt.value ? 'active' : ''}`}
                      onClick={() =>
                        setPostFilter((f) => ({
                          ...f,
                          lang: f.lang === opt.value ? '' : opt.value
                        }))
                      }
                    >
                      {opt.label}
                      <span className="chip-count">{opt.count}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            {/* 搜索结果排序（明确标注仅排已返回结果） */}
            {merged.length > 1 ? (
              <div className="filter-row">
                <span className="filter-label">排序</span>
                <div className="chips">
                  {(['default', 'score', 'year', 'sources', 'time'] as BrowseSort[]).map((s) => (
                    <button
                      key={s}
                      type="button"
                      className={`chip ${postFilter.sort === s ? 'active' : ''}`}
                      onClick={() => setPostFilter((f) => ({ ...f, sort: s }))}
                    >
                      {SEARCH_SORT_LABELS[s]}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* ---------- 海报网格 / 空态 / 加载态 ---------- */}
      {usable.length && (busy || source.length || (isBrowsing && browse.bucket)) ? (
        visible.length ? (
          <div className="poster-grid">
            {rendered.map((vod) => (
              <VodCard
                key={`${vod.siteKey}-${vod.vod_id}`}
                vod={vod}
                preferredSiteKey={!isBrowsing ? postFilter.siteKey : browse.filter.siteKey}
              />
            ))}
          </div>
        ) : (
          <EmptyState
            title={busy ? '正在加载…' : '当前条件下没有匹配内容'}
            desc={
              busy
                ? '正在向各影视源拉取数据，结果会很快出现。'
                : isBrowsing && hasActiveCategoryFilter(browse.filter)
                  ? '部分片源不支持服务端筛选或本页结果中没有命中，可以放宽筛选条件、切换片源，或向下加载更多。'
                  : !isBrowsing && hasPostFilters
                    ? '当前筛选条件过滤掉了全部已返回结果，可以一键清空结果筛选查看全部命中。'
                    : isBrowsing
                      ? '换个分类试试，或者到「影视源」页测试站点是否可用。'
                      : '换个关键词试试，或者检查站点是否可用。'
            }
            actions={
              !busy ? (
                isBrowsing && hasActiveCategoryFilter(browse.filter) ? (
                  <button type="button" className="btn btn-primary" onClick={() => void resetBrowseFilter()}>
                    一键清空筛选
                  </button>
                ) : !isBrowsing && hasPostFilters ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => setPostFilter(emptyPostFilter())}
                  >
                    清空结果筛选
                  </button>
                ) : isBrowsing && browse.error ? (
                  <button
                    type="button"
                    className="btn btn-primary"
                    onClick={() => void browseCategory(browse.bucket, browse.sub, browse.filter)}
                  >
                    <Icon name="refresh" size={13} /> 重试
                  </button>
                ) : undefined
              ) : undefined
            }
          />
        )
      ) : null}

      {isBrowsing && browse.bucket && !browse.running ? (
        <div className="load-more" ref={sentinelRef}>
          {browse.error ? (
            <>
              <span className="text-3 fs-13">下一页加载失败：{browse.error}</span>
              <button type="button" className="btn" onClick={() => void browseMore()}>
                <Icon name="refresh" size={13} />
                重试
              </button>
            </>
          ) : browse.loadingMore ? (
            <span className="text-3 fs-13 hstack" style={{ gap: 8 }}>
              <span className="spin" />
              正在加载第 {browse.page + 1} / {browse.pageCount} 页…
            </span>
          ) : browse.page < browse.pageCount ? (
            <span className="text-3 fs-13">向下滚动自动加载 · 第 {browse.page} / {browse.pageCount} 页</span>
          ) : (
            <span className="text-3 fs-13">已经到底了 · 共 {browse.page} 页</span>
          )}
        </div>
      ) : null}

      {!busy && source.length && failedSites.length ? (
        <details className="failed-sites">
          <summary>
            {failedSites.length} 个站点没有返回结果
            <span className="text-3 fs-12">（点开看原因）</span>
          </summary>
          <div className="list">
            {failedSites.map((r) => (
              <div className="list-row" key={r.siteKey}>
                <div className="list-row-main">
                  <div className="list-row-title">{r.siteName}</div>
                  <div className="list-row-sub">{r.message}</div>
                </div>
              </div>
            ))}
          </div>
        </details>
      ) : null}
    </div>
  )
}

/** 收集所选片源在当前分类下原生声明的某维度选项（兼容 TVBox filters 格式） */
function collectNativeOptions(
  caps: SiteFilterCapability[],
  keys: string[]
): Array<{ value: string; label: string }> {
  const out: Array<{ value: string; label: string }> = []
  const seen = new Set<string>()
  for (const cap of caps) {
    if (!cap.nativeFilters) continue
    for (const dims of Object.values(cap.nativeFilters)) {
      for (const dim of dims as FilterDimension[]) {
        if (!keys.includes(dim.key.toLowerCase())) continue
        for (const opt of dim.values) {
          if (seen.has(opt.value)) continue
          seen.add(opt.value)
          out.push(opt)
        }
      }
    }
  }
  return out
}

/** 计算一组站点在某一维度上的总体服务端支持状态 */
function aggregateFieldSupport(
  caps: SiteFilterCapability[],
  field: 'area' | 'year' | 'class' | 'lang' | 'byScore'
): { supported: number; unsupported: number; unknown: number; total: number } {
  let supported = 0
  let unsupported = 0
  let unknown = 0
  for (const c of caps) {
    const st = c.fields[field]
    if (st === 'supported') supported++
    else if (st === 'unsupported') unsupported++
    else unknown++
  }
  return { supported, unsupported, unknown, total: caps.length }
}

/** 分类浏览的完整筛选栏 */
function BrowseFilterPanel({
  categories,
  capabilities,
  facets,
  showAllGenres,
  onToggleAllGenres,
  onUpdateFilter,
  onResetFilter
}: {
  categories: CategoryBucket[]
  capabilities: Record<string, SiteFilterCapability>
  facets: ReturnType<typeof extractMetadataFacets>
  showAllGenres: boolean
  onToggleAllGenres: () => void
  onUpdateFilter: (patch: Partial<CategoryFilter>) => void
  onResetFilter: () => void
}): JSX.Element | null {
  // 细粒度订阅（同主组件）：避免翻页追加结果时整块筛选栏跟着重渲染
  const browse = {
    bucket: useApp((s) => s.browse.bucket),
    sub: useApp((s) => s.browse.sub),
    filter: useApp((s) => s.browse.filter),
    page: useApp((s) => s.browse.page),
    pageCount: useApp((s) => s.browse.pageCount),
    running: useApp((s) => s.browse.running),
    loadingMore: useApp((s) => s.browse.loadingMore),
    filterSummary: useApp((s) => s.browse.filterSummary)
  }
  const browseCategory = useApp((s) => s.browseCategory)
  const browseMore = useApp((s) => s.browseMore)
  const [boostingLocal, setBoostingLocal] = useState(false)

  async function loadExtraPages(): Promise<void> {
    if (boostingLocal) return
    setBoostingLocal(true)
    try {
      for (let i = 0; i < 2; i++) {
        const cur = useApp.getState().browse
        if (!cur.bucket || cur.page >= cur.pageCount || cur.error) break
        await browseMore()
      }
    } finally {
      setBoostingLocal(false)
    }
  }

  const bucket = categories.find((c) => c.name === browse.bucket)

  const pickedSubs = useMemo(
    () =>
      !bucket
        ? []
        : browse.sub
          ? bucket.subs.filter((s) => s.name === browse.sub)
          : bucket.subs,
    [bucket, browse.sub]
  )

  // 当前分类/子分类下可用的片源列表（去重）
  const availableSites = useMemo(() => {
    const map = new Map<string, string>()
    for (const sub of pickedSubs) {
      for (const s of sub.sites) {
        if (!map.has(s.siteKey)) map.set(s.siteKey, s.siteName)
      }
    }
    return [...map.entries()].map(([siteKey, siteName]) => ({ siteKey, siteName }))
  }, [pickedSubs])

  // 当前受选中的站点能力集合
  const scopedSiteKeys = browse.filter.siteKey
    ? [browse.filter.siteKey]
    : availableSites.map((s) => s.siteKey)
  const scopedCaps = useMemo(
    () =>
      scopedSiteKeys
        .map((k) => capabilities[k])
        .filter((c): c is SiteFilterCapability => Boolean(c)),
    [scopedSiteKeys, capabilities]
  )

  const areaSupport = aggregateFieldSupport(scopedCaps, 'area')
  const yearSupport = aggregateFieldSupport(scopedCaps, 'year')
  const classSupport = aggregateFieldSupport(scopedCaps, 'class')
  const langSupport = aggregateFieldSupport(scopedCaps, 'lang')
  const scoreSupport = aggregateFieldSupport(scopedCaps, 'byScore')

  // 合并选项：仅展示源原生支持、实测服务端有效或当前已加载元数据中真实存在的选项，绝不造假按钮
  const areaOptions = useMemo(() => {
    const map = new Map<string, { value: string; label: string; count?: number }>()
    for (const o of collectNativeOptions(scopedCaps, ['area', 'region'])) {
      map.set(o.value, o)
    }
    for (const o of facets.areas) {
      const prev = map.get(o.value)
      map.set(o.value, { value: o.value, label: prev?.label ?? o.label, count: o.count })
    }
    // 只有存在支持（或允许服务端筛选且尚未排除）的片源时，才补充实测有效的常见地区词
    const canServerArea = areaSupport.supported > 0 || (areaSupport.unknown > 0 && areaSupport.total > 0)
    if (canServerArea) {
      for (const a of SERVER_COMMON_AREAS) {
        if (!map.has(a)) map.set(a, { value: a, label: a })
      }
    }
    if (browse.filter.area && !map.has(browse.filter.area)) {
      map.set(browse.filter.area, { value: browse.filter.area, label: browse.filter.area })
    }
    return [...map.values()]
  }, [scopedCaps, facets.areas, areaSupport.supported, areaSupport.unknown, areaSupport.total, browse.filter.area])

  const yearOptions = useMemo(() => {
    const map = new Map<string, { value: string; label: string; count?: number }>()
    for (const o of collectNativeOptions(scopedCaps, ['year'])) {
      map.set(o.value, o)
    }
    for (const o of facets.years) {
      map.set(o.value, { value: o.value, label: o.label, count: o.count })
    }
    const canServerYear = yearSupport.supported > 0 || (yearSupport.unknown > 0 && yearSupport.total > 0)
    if (canServerYear) {
      for (const y of serverCommonYears()) {
        if (!map.has(y)) map.set(y, { value: y, label: y })
      }
    }
    if (browse.filter.year && !map.has(browse.filter.year)) {
      map.set(browse.filter.year, { value: browse.filter.year, label: browse.filter.year })
    }
    return [...map.values()].sort((a, b) => Number(b.value) - Number(a.value))
  }, [scopedCaps, facets.years, yearSupport.supported, yearSupport.unknown, yearSupport.total, browse.filter.year])

  const genreOptions = useMemo(() => {
    const map = new Map<string, { value: string; label: string; count?: number }>()
    for (const o of collectNativeOptions(scopedCaps, ['class', 'cate', 'genre', 'type'])) {
      map.set(o.value, o)
    }
    for (const o of facets.genres) {
      // 跳过和当前子分类完全同名的标签（避免冗余）
      if (browse.sub && (o.value === browse.sub || o.value === `${browse.sub}片`)) continue
      map.set(o.value, { value: o.value, label: o.label, count: o.count })
    }
    if (browse.filter.genre && !map.has(browse.filter.genre)) {
      map.set(browse.filter.genre, { value: browse.filter.genre, label: browse.filter.genre })
    }
    return [...map.values()]
  }, [scopedCaps, facets.genres, browse.sub, browse.filter.genre])

  const langOptions = useMemo(() => {
    const map = new Map<string, { value: string; label: string; count?: number }>()
    for (const o of collectNativeOptions(scopedCaps, ['lang', 'language'])) {
      map.set(o.value, o)
    }
    for (const o of facets.langs) {
      map.set(o.value, { value: o.value, label: o.label, count: o.count })
    }
    // 仅当存在实测支持服务端 lang 的片源时补充常见语言词
    if (langSupport.supported > 0) {
      for (const l of SERVER_COMMON_LANGS) {
        if (!map.has(l)) map.set(l, { value: l, label: l })
      }
    }
    if (browse.filter.lang && !map.has(browse.filter.lang)) {
      map.set(browse.filter.lang, { value: browse.filter.lang, label: browse.filter.lang })
    }
    return [...map.values()]
  }, [scopedCaps, facets.langs, langSupport.supported, browse.filter.lang])

  if (!bucket) return null

  const active = hasActiveCategoryFilter(browse.filter)
  const sortVal = browse.filter.sort ?? 'default'
  const selectedSiteName = availableSites.find((s) => s.siteKey === browse.filter.siteKey)?.siteName

  const scopeBadge = (
    sup: ReturnType<typeof aggregateFieldSupport>
  ): { text: string; cls: string; title: string } => {
    if (sup.total === 0) return { text: '未就绪', cls: 'scope-local', title: '暂无可用站点' }
    if (sup.supported === sup.total) {
      return { text: '服务端全库', cls: 'scope-server', title: '当前全部所选片源经实测支持服务端全库筛选' }
    }
    if (sup.supported > 0) {
      return {
        text: `部分服务端 (${sup.supported}/${sup.total})`,
        cls: 'scope-partial',
        title: `${sup.supported} 个片源支持服务端全库筛选，其余片源仅对已加载结果本地过滤`
      }
    }
    if (sup.unknown > 0) {
      return {
        text: '按源自动判定',
        cls: 'scope-partial',
        title: '首次选择该条件时将自动实证各片源是否支持服务端筛选，不支持的降级为本地已加载结果过滤'
      }
    }
    return {
      text: '仅已加载结果',
      cls: 'scope-local',
      title: '当前所选片源不支持服务端该维度筛选，仅对已加载结果本地过滤'
    }
  }

  const areaBadge = scopeBadge(areaSupport)
  const yearBadge = scopeBadge(yearSupport)
  const classBadge = scopeBadge(classSupport)
  const langBadge = scopeBadge(langSupport)

  const summary = browse.filterSummary

  return (
    <div className="filter-panel">
      {/* 当前筛选路径汇总 + 一键清空（始终显式可见，杜绝隐藏过滤） */}
      <div className="filter-panel-head">
        <div className="filter-breadcrumb">
          <span className="crumb-main">{browse.bucket}</span>
          <span className="crumb-sep">→</span>
          <span className="crumb-main">{browse.sub || '全部子分类'}</span>
          {selectedSiteName ? (
            <button
              type="button"
              className="active-pill"
              onClick={() => onUpdateFilter({ siteKey: '' })}
              title="点击取消片源限定"
            >
              片源：{selectedSiteName} ×
            </button>
          ) : null}
          {browse.filter.area ? (
            <button
              type="button"
              className="active-pill"
              onClick={() => onUpdateFilter({ area: '' })}
              title="点击取消地区筛选"
            >
              {browse.filter.area} ×
            </button>
          ) : null}
          {browse.filter.year ? (
            <button
              type="button"
              className="active-pill"
              onClick={() => onUpdateFilter({ year: '' })}
              title="点击取消年份筛选"
            >
              {browse.filter.year} ×
            </button>
          ) : null}
          {browse.filter.genre ? (
            <button
              type="button"
              className="active-pill"
              onClick={() => onUpdateFilter({ genre: '' })}
              title="点击取消题材筛选"
            >
              {browse.filter.genre} ×
            </button>
          ) : null}
          {browse.filter.lang ? (
            <button
              type="button"
              className="active-pill"
              onClick={() => onUpdateFilter({ lang: '' })}
              title="点击取消语言筛选"
            >
              {browse.filter.lang} ×
            </button>
          ) : null}
          {sortVal !== 'default' ? (
            <button
              type="button"
              className="active-pill"
              onClick={() => onUpdateFilter({ sort: 'default' })}
              title="点击恢复默认排序"
            >
              {scoreSupport.supported > 0 && sortVal === 'score'
                ? '评分高（服务端）'
                : SORT_LABELS[sortVal]}{' '}
              ×
            </button>
          ) : (
            <span className="crumb-sort">{SORT_LABELS.default}</span>
          )}
        </div>

        <div className="filter-panel-actions">
          {!browse.filter.siteKey && (browse.filter.area || browse.filter.year || browse.filter.genre || browse.filter.lang) ? (
            <button
              type="button"
              className={`chip ${browse.filter.serverOnly ? 'active' : ''}`}
              title="开启后仅请求经实测支持当前服务端全库筛选的片源，跳过仅能本地过滤的片源"
              onClick={() => onUpdateFilter({ serverOnly: !browse.filter.serverOnly })}
            >
              仅看全库筛选源
            </button>
          ) : null}
          {active ? (
            <button type="button" className="btn btn-sm" onClick={onResetFilter}>
              一键清空筛选
            </button>
          ) : null}
        </div>
      </div>

      {/* 诚实范围回显条：清楚告知哪些源走了服务端全库筛选，哪些源仅本地过滤了已加载结果 */}
      {summary && summary.activeFields.length > 0 ? (
        <div className="filter-scope-summary">
          {summary.serverSites.length > 0 ? (
            <span className="scope-item scope-server">
              服务端全库筛选：{summary.serverSites.join('、')}
            </span>
          ) : null}
          {summary.partialSites.length > 0 ? (
            <span className="scope-item scope-partial">
              部分服务端 / 其余本地过滤：{summary.partialSites.join('、')}
            </span>
          ) : null}
          {summary.localSites.length > 0 ? (
            <span className="scope-item scope-local">
              仅过滤已加载结果（非全库）：{summary.localSites.join('、')}
            </span>
          ) : null}
          {summary.skippedSites.length > 0 ? (
            <span className="scope-item scope-local">
              已跳过不支持服务端筛选的源：{summary.skippedSites.join('、')}
            </span>
          ) : null}
          {(summary.localSites.length > 0 || summary.partialSites.length > 0) &&
          browse.page < browse.pageCount ? (
            <button
              type="button"
              className="btn btn-sm"
              disabled={boostingLocal || browse.loadingMore || browse.running}
              onClick={() => void loadExtraPages()}
              title="为仅支持本地筛选的片源再多拉取 2 页并汇总过滤，诚实扩大本地匹配范围"
            >
              {boostingLocal ? <span className="spin" /> : <Icon name="plus" size={12} />}{' '}
              多拉 2 页补充本地结果（当前第 {browse.page} 页）
            </button>
          ) : null}
        </div>
      ) : null}

      {/* 行 1：子分类（保留 .sub-bar 以完全兼容原有自检断言） */}
      {bucket.subs.length >= 2 ? (
        <div className="filter-row">
          <span className="filter-label">子分类</span>
          <div className="chips sub-bar-inline sub-bar">
            <button
              type="button"
              className={`chip ${browse.sub ? '' : 'active'}`}
              onClick={() => void browseCategory(bucket.name, '', browse.filter)}
            >
              全部
            </button>
            {bucket.subs.map((s) => (
              <button
                key={s.name}
                type="button"
                className={`chip ${browse.sub === s.name ? 'active' : ''}`}
                title={`${s.sites.length} 个站点里有这个子分类（服务端全库生效）`}
                onClick={() =>
                  void browseCategory(bucket.name, browse.sub === s.name ? '' : s.name, browse.filter)
                }
              >
                {s.name}
                <span className="chip-count">{s.sites.length}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {/* 行 2：片源 */}
      {availableSites.length > 1 ? (
        <div className="filter-row">
          <span className="filter-label">片源</span>
          <div className="chips">
            <button
              type="button"
              className={`chip ${!browse.filter.siteKey ? 'active' : ''}`}
              onClick={() => onUpdateFilter({ siteKey: '' })}
            >
              全部片源
              <span className="chip-count">{availableSites.length}</span>
            </button>
            {availableSites.map((s) => {
              const cap = capabilities[s.siteKey]
              const supportedNames = cap
                ? [
                    cap.fields.area === 'supported' ? '地区' : '',
                    cap.fields.year === 'supported' ? '年份' : '',
                    cap.fields.class === 'supported' ? '题材' : '',
                    cap.fields.lang === 'supported' ? '语言' : ''
                  ].filter(Boolean)
                : []
              const tip = cap
                ? supportedNames.length
                  ? `实测支持服务端全库筛选：${supportedNames.join(' / ')}`
                  : cap.probed
                    ? cap.reason ?? '实测不支持服务端参数筛选，仅支持本地过滤已加载结果'
                    : '首次按条件筛选时自动验证服务端能力'
                : s.siteName
              return (
                <button
                  key={s.siteKey}
                  type="button"
                  className={`chip ${browse.filter.siteKey === s.siteKey ? 'active' : ''}`}
                  title={tip}
                  onClick={() =>
                    onUpdateFilter({
                      siteKey: browse.filter.siteKey === s.siteKey ? '' : s.siteKey
                    })
                  }
                >
                  {s.siteName}
                  {supportedNames.length ? (
                    <span className="chip-cap-ok" title={tip}>
                      全库
                    </span>
                  ) : cap?.probed ? (
                    <span className="chip-cap-local" title={tip}>
                      本地
                    </span>
                  ) : null}
                </button>
              )
            })}
          </div>
        </div>
      ) : null}

      {/* 行 3：地区 */}
      <div className="filter-row">
        <span className="filter-label">
          地区
          <span className={`filter-mini-badge ${areaBadge.cls}`} title={areaBadge.title}>
            {areaBadge.text}
          </span>
        </span>
        <div className="chips">
          {areaOptions.length > 0 ? (
            <>
              <button
                type="button"
                className={`chip ${!browse.filter.area ? 'active' : ''}`}
                onClick={() => onUpdateFilter({ area: '' })}
              >
                全部
              </button>
              {areaOptions.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`chip ${browse.filter.area === opt.value ? 'active' : ''}`}
                  onClick={() =>
                    onUpdateFilter({ area: browse.filter.area === opt.value ? '' : opt.value })
                  }
                >
                  {opt.label}
                  {opt.count ? <span className="chip-count">{opt.count}</span> : null}
                </button>
              ))}
            </>
          ) : (
            <span className="filter-disabled-note">
              当前已加载影片未提供地区字段，且所选片源不支持服务端地区筛选
            </span>
          )}
        </div>
      </div>

      {/* 行 4：年份 */}
      <div className="filter-row">
        <span className="filter-label">
          年份
          <span className={`filter-mini-badge ${yearBadge.cls}`} title={yearBadge.title}>
            {yearBadge.text}
          </span>
        </span>
        <div className="chips">
          {yearOptions.length > 0 ? (
            <>
              <button
                type="button"
                className={`chip ${!browse.filter.year ? 'active' : ''}`}
                onClick={() => onUpdateFilter({ year: '' })}
              >
                全部
              </button>
              {yearOptions.slice(0, 16).map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`chip ${browse.filter.year === opt.value ? 'active' : ''}`}
                  onClick={() =>
                    onUpdateFilter({ year: browse.filter.year === opt.value ? '' : opt.value })
                  }
                >
                  {opt.label}
                  {opt.count ? <span className="chip-count">{opt.count}</span> : null}
                </button>
              ))}
            </>
          ) : (
            <span className="filter-disabled-note">
              当前已加载影片未提供年份字段，且所选片源不支持服务端年份筛选
            </span>
          )}
        </div>
      </div>

      {/* 行 5：类型 / 题材（基于源原生 filters 或实际 vod_class 元数据） */}
      <div className="filter-row">
        <span className="filter-label">
          题材
          <span className={`filter-mini-badge ${classBadge.cls}`} title={classBadge.title}>
            {classBadge.text}
          </span>
        </span>
        <div className="chips">
          {genreOptions.length > 0 ? (
            <>
              <button
                type="button"
                className={`chip ${!browse.filter.genre ? 'active' : ''}`}
                onClick={() => onUpdateFilter({ genre: '' })}
              >
                全部
              </button>
              {(showAllGenres ? genreOptions : genreOptions.slice(0, 14)).map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`chip ${browse.filter.genre === opt.value ? 'active' : ''}`}
                  onClick={() =>
                    onUpdateFilter({ genre: browse.filter.genre === opt.value ? '' : opt.value })
                  }
                >
                  {opt.label}
                  {opt.count ? <span className="chip-count">{opt.count}</span> : null}
                </button>
              ))}
              {genreOptions.length > 14 ? (
                <button type="button" className="chip" onClick={onToggleAllGenres}>
                  {showAllGenres ? '收起' : `展开全部 (${genreOptions.length})`}
                </button>
              ) : null}
            </>
          ) : (
            <span className="filter-disabled-note">当前结果未返回细分题材标签（可先通过上方「子分类」切换）</span>
          )}
        </div>
      </div>

      {/* 行 6：语言 */}
      <div className="filter-row">
        <span className="filter-label">
          语言
          <span className={`filter-mini-badge ${langBadge.cls}`} title={langBadge.title}>
            {langBadge.text}
          </span>
        </span>
        <div className="chips">
          {langOptions.length > 0 ? (
            <>
              <button
                type="button"
                className={`chip ${!browse.filter.lang ? 'active' : ''}`}
                onClick={() => onUpdateFilter({ lang: '' })}
              >
                全部
              </button>
              {langOptions.slice(0, 12).map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  className={`chip ${browse.filter.lang === opt.value ? 'active' : ''}`}
                  onClick={() =>
                    onUpdateFilter({ lang: browse.filter.lang === opt.value ? '' : opt.value })
                  }
                >
                  {opt.label}
                  {opt.count ? <span className="chip-count">{opt.count}</span> : null}
                </button>
              ))}
            </>
          ) : (
            <span className="filter-disabled-note">
              当前已加载影片未提供语言字段，且所选片源不支持服务端语言筛选
            </span>
          )}
        </div>
      </div>

      {/* 行 7：排序（明确区分服务端全库默认排序 vs 仅对已加载结果排序） */}
      <div className="filter-row">
        <span className="filter-label">排序</span>
        <div className="chips">
          {(['default', 'time', 'score', 'year', 'sources'] as BrowseSort[]).map((s) => {
            const label =
              s === 'score' && scoreSupport.supported > 0
                ? scoreSupport.supported === scoreSupport.total
                  ? '评分高（服务端全库）'
                  : '评分高（部分服务端）'
                : SORT_LABELS[s]
            return (
              <button
                key={s}
                type="button"
                className={`chip ${sortVal === s ? 'active' : ''}`}
                title={
                  s === 'default'
                    ? '采用接口默认顺序（通常按最近更新全库排序）'
                    : '仅对当前已经加载到列表里的影片重新排序，不会改写服务端未加载页顺序'
                }
                onClick={() => onUpdateFilter({ sort: s })}
              >
                {label}
              </button>
            )
          })}
        </div>
      </div>
    </div>
  )
}

/** 大类下有多少个站点能查（一个站点可能在多个子分类里出现，要去重） */
function bucketSites(bucket: CategoryBucket | undefined): number {
  if (!bucket) return 0
  return new Set(bucket.subs.flatMap((s) => s.sites.map((x) => x.siteKey))).size
}

/** 目录页的副标题：说明有多少个站点能读出来分类 */
function BrowseSub({ visibleCount }: { visibleCount: number }): JSX.Element {
  const categories = useApp((s) => s.categories)
  const browse = {
    bucket: useApp((s) => s.browse.bucket),
    sub: useApp((s) => s.browse.sub),
    filter: useApp((s) => s.browse.filter),
    results: useApp((s) => s.browse.results)
  }
  if (browse.bucket) {
    const bucket = categories.find((c) => c.name === browse.bucket)
    const picked = browse.sub
      ? (bucket?.subs.filter((s) => s.name === browse.sub) ?? [])
      : (bucket?.subs ?? [])
    const siteCount = browse.filter.siteKey
      ? 1
      : new Set(picked.flatMap((s) => s.sites.map((x) => x.siteKey))).size
    return (
      <>
        「{browse.bucket}
        {browse.sub ? ` · ${browse.sub}` : ''}」· 来自 {siteCount} 个站点 · 累计{' '}
        {browse.results.reduce((n, r) => n + r.list.length, 0)} 条 · 合并展示 {visibleCount} 部
      </>
    )
  }
  return <>按类型浏览各个影视源的内容，选一个分类开始</>
}

function CategoryBar({
  categories,
  loading,
  active,
  onPick
}: {
  categories: CategoryBucket[]
  loading: boolean
  active: string
  onPick: (name: string) => void
}): JSX.Element {
  if (loading && !categories.length) {
    return (
      <div className="cat-bar">
        <span className="text-3 fs-13 hstack" style={{ gap: 8 }}>
          <span className="spin" /> 正在读取各站点的分类…
        </span>
      </div>
    )
  }
  if (!categories.length) {
    return (
      <div className="cat-bar">
        <span className="text-3 fs-13">
          没有读到分类目录。只有苹果CMS类型的站点支持分类浏览，可以先到「影视源」页测试一下站点。
        </span>
      </div>
    )
  }
  return (
    <div className="cat-grid">
      {categories.map((c) => (
        <button
          key={c.name}
          type="button"
          className={`cat-card ${active === c.name ? 'active' : ''}`}
          onClick={() => onPick(c.name)}
        >
          <span className="cat-name">{c.name}</span>
          <span className="cat-meta">
            {bucketSites(c)} 个源 · {c.subs.length} 个子分类
          </span>
        </button>
      ))}
    </div>
  )
}
