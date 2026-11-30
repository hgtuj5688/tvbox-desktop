import { useCallback, useEffect, useMemo, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { EmptyState } from '@/components/EmptyState'
import { Poster } from '@/components/Poster'
import { Icon } from '@/components/icons'
import { detailKey, findSourceGroup, libraryKey, toFavoriteInput, useApp } from '@/store/useApp'
import { pickPlayableLine } from '@/utils/media'
import { formatBitrate, formatDurationBrief, formatFileSize } from '@shared/mediaMeta'
import type { MediaProbeInfo } from '@shared/types'

/** 从列表页/收藏/历史里先凑出来的一份「已知信息」，用来把详情页的头几秒填满 */
interface PreviewInfo {
  name: string
  pic?: string
  remarks?: string
  score?: string
}

export function Detail(): JSX.Element {
  const { siteKey = '', vodId = '' } = useParams()
  const navigate = useNavigate()
  const sites = useApp((s) => s.sites)
  const details = useApp((s) => s.details)
  const loadDetail = useApp((s) => s.loadDetail)
  const searchResults = useApp((s) => s.search.results)
  const browseResults = useApp((s) => s.browse.results)
  const filterCommentary = useApp((s) => s.settings?.filterCommentary ?? true)
  const favorites = useApp((s) => s.favorites)
  const history = useApp((s) => s.history)
  const toggleFavorite = useApp((s) => s.toggleFavorite)

  /**
   * 从搜索页点进来时数据在 search.results，从分类浏览点进来时在 browse.results。
   * 两个都要看，否则分类浏览进来的详情页既拿不到片源列表、也没有可用的已知信息。
   */
  const crossResults = useMemo(() => {
    const hasSite = (rs: typeof searchResults): boolean => rs.some((r) => r.siteKey === siteKey)
    if (hasSite(searchResults)) return searchResults
    if (hasSite(browseResults)) return browseResults
    return searchResults
  }, [searchResults, browseResults, siteKey])

  const [favoriteBusy, setFavoriteBusy] = useState(false)

  const key = detailKey(siteKey, vodId)
  const detail = details[key]
  const site = sites.find((s) => s.key === siteKey)
  const favorited = favorites.some((f) => libraryKey(f.siteKey, f.vodId) === libraryKey(siteKey, vodId))

  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [lineIndex, setLineIndex] = useState(0)
  const [previewEpIdx, setPreviewEpIdx] = useState(0)
  const [descOpen, setDescOpen] = useState(false)
  const [reversed, setReversed] = useState(false)

  /** 当前线路/指定集的播放前画质与文件大小探测结果 */
  const [probeMap, setProbeMap] = useState<Record<string, MediaProbeInfo>>({})
  const [probingUrl, setProbingUrl] = useState('')
  /** 多片源画质/大小对比结果（按 `${siteKey}::${vodId}` 索引） */
  const [sourceProbes, setSourceProbes] = useState<Record<string, MediaProbeInfo>>({})
  const [comparingSources, setComparingSources] = useState(false)

  const referer = useMemo(() => {
    const api = site?.api ?? ''
    if (!/^https?:\/\//i.test(api)) return undefined
    try {
      return `${new URL(api).origin}/`
    } catch {
      return undefined
    }
  }, [site?.api])

  /**
   * 点进来的那张卡上其实已经有片名、海报、备注了 —— 先拿它把详情页画出来。
   *
   * 详情要等一到三秒（一个站点一次请求），以前这段时间只有一个转圈，
   * 页面看上去像卡住了。搜索/分类的结果、收藏、观看历史都留着这些字段，
   * 按优先级找一遍；都没有（比如直接刷新详情页）才回退到骨架屏。
   */
  const preview = useMemo<PreviewInfo | null>(() => {
    for (const r of crossResults) {
      if (r.siteKey !== siteKey) continue
      const hit = r.list.find((v) => v.vod_id === vodId)
      if (hit) {
        return {
          name: hit.vod_name,
          pic: hit.vod_pic,
          remarks: hit.vod_remarks,
          score: hit.vod_score
        }
      }
    }
    const fav = favorites.find((f) => f.siteKey === siteKey && f.vodId === vodId)
    if (fav) return { name: fav.name, pic: fav.pic, remarks: fav.remarks, score: fav.score }
    for (const g of history) {
      const h = g.items.find((i) => i.siteKey === siteKey && i.vodId === vodId)
      if (h) return { name: h.name, pic: h.pic }
    }
    return null
  }, [crossResults, favorites, history, siteKey, vodId])

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    setLineIndex(0)
    setPreviewEpIdx(0)
    setDescOpen(false)
    loadDetail(siteKey, vodId)
      .then((d) => {
        if (!alive) return
        // 默认选中第一条「地址看起来能直接播」的线路，避免落到分享页上黑屏
        setLineIndex(pickPlayableLine(d.lines))
        setLoading(false)
      })
      .catch((err: Error) => {
        if (alive) {
          setError(err.message)
          setLoading(false)
        }
      })
    return () => {
      alive = false
    }
  }, [siteKey, vodId, loadDetail])

  const line = detail?.lines[lineIndex]
  const episodes = useMemo(
    () => (line ? (reversed ? [...line.episodes].reverse() : line.episodes) : []),
    [line, reversed]
  )

  const previewEpisode = line?.episodes[previewEpIdx] ?? line?.episodes[0]
  const currentProbe = previewEpisode ? probeMap[previewEpisode.url] : undefined

  const runProbeForUrl = useCallback(
    async (url: string, options: { force?: boolean; resolvePage?: boolean } = {}): Promise<void> => {
      if (!url) return
      setProbingUrl(url)
      try {
        const res = await window.api.player.probe(url, { referer, ...options })
        setProbeMap((prev) => ({ ...prev, [url]: res }))
      } finally {
        setProbingUrl((cur) => (cur === url ? '' : cur))
      }
    },
    [referer]
  )

  // 进入详情页或切换线路 / 预览剧集时，自动轻量探测一次清晰度与大小（命中 30 分钟缓存零额外请求）
  useEffect(() => {
    const url = previewEpisode?.url
    if (!url) return
    let alive = true
    setProbingUrl(url)
    window.api.player
      .probe(url, { referer })
      .then((res) => {
        if (!alive) return
        setProbeMap((prev) => ({ ...prev, [url]: res }))
        setSourceProbes((prev) => ({ ...prev, [`${siteKey}::${vodId}`]: res }))
      })
      .finally(() => {
        if (alive) setProbingUrl((cur) => (cur === url ? '' : cur))
      })
    return () => {
      alive = false
    }
  }, [previewEpisode?.url, referer, siteKey, vodId])

  /**
   * 同一部影片的全部片源。搜索结果里归一化片名相同的就是同一部，
   * 当前这条永远排在第一个（即使它没出现在搜索结果里）。
   */
  const sources = useMemo(() => {
    if (!detail) return []
    const siteNames = new Map(sites.map((s) => [s.key, s.name]))
    return findSourceGroup(
      crossResults,
      { siteKey, vodId, vodName: detail.vod_name },
      siteNames,
      filterCommentary
    )
  }, [crossResults, detail, siteKey, vodId, sites, filterCommentary])

  /** 一键对比所有同名片源的清晰度与文件大小，返回实测映射表 */
  const compareAllSources = useCallback(async (): Promise<Record<string, MediaProbeInfo>> => {
    if (comparingSources || sources.length < 2) return sourceProbes
    setComparingSources(true)
    const collected: Record<string, MediaProbeInfo> = { ...sourceProbes }
    try {
      const queue = [...sources]
      let cursor = 0
      const worker = async (): Promise<void> => {
        for (;;) {
          const idx = cursor++
          if (idx >= queue.length) return
          const item = queue[idx]
          const k = `${item.siteKey}::${item.vod_id}`
          try {
            const d = await loadDetail(item.siteKey, item.vod_id)
            const bestIdx = pickPlayableLine(d.lines)
            const epUrl = d.lines[bestIdx]?.episodes[0]?.url
            if (!epUrl) {
              const info: MediaProbeInfo = {
                url: '',
                ok: false,
                ms: 0,
                kind: 'unknown',
                error: '无可用剧集地址',
                at: Date.now()
              }
              collected[k] = info
              setSourceProbes((prev) => ({ ...prev, [k]: info }))
              continue
            }
            const itemSite = sites.find((s) => s.key === item.siteKey)
            let itemRef: string | undefined
            if (itemSite?.api && /^https?:\/\//i.test(itemSite.api)) {
              try {
                itemRef = `${new URL(itemSite.api).origin}/`
              } catch {
                itemRef = undefined
              }
            }
            const res = await window.api.player.probe(epUrl, { referer: itemRef })
            collected[k] = res
            setSourceProbes((prev) => ({ ...prev, [k]: res }))
            setProbeMap((prev) => ({ ...prev, [epUrl]: res }))
          } catch (err) {
            const info: MediaProbeInfo = {
              url: '',
              ok: false,
              ms: 0,
              kind: 'unknown',
              error: (err as Error).message || '读取详情失败',
              at: Date.now()
            }
            collected[k] = info
            setSourceProbes((prev) => ({ ...prev, [k]: info }))
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, queue.length) }, () => worker()))
    } finally {
      setComparingSources(false)
    }
    return collected
  }, [comparingSources, sources, loadDetail, sites, sourceProbes])

  /** 在已完成对比的片源里按「可直连 > 分辨率高 > 码率高 > 响应快」选出最佳片源 */
  const bestSourceKey = useMemo(() => {
    const scoreOf = (p: MediaProbeInfo | undefined): number => {
      if (!p || !p.ok || p.kind === 'page') return -1
      const pixels = (p.width ?? 0) * (p.height ?? 0)
      const br = Math.min(20_000_000, p.bitrate ?? 0) / 1_000_000
      const speedBonus = Math.max(0, 10 - (p.ms || 0) / 1000)
      return 1_000_000_000 + pixels * 100 + br * 1000 + speedBonus
    }
    let bestKey = ''
    let bestScore = -1
    for (const s of sources) {
      const k = `${s.siteKey}::${s.vod_id}`
      const sc = scoreOf(sourceProbes[k])
      if (sc > bestScore) {
        bestScore = sc
        bestKey = k
      }
    }
    return bestKey
  }, [sources, sourceProbes])

  /** 一键优选并切到画质最高且可直连的片源 */
  const pickBestSource = useCallback(async (): Promise<void> => {
    const results = await compareAllSources()
    const scoreOf = (p: MediaProbeInfo | undefined): number => {
      if (!p || !p.ok || p.kind === 'page') return -1
      const pixels = (p.width ?? 0) * (p.height ?? 0)
      const br = Math.min(20_000_000, p.bitrate ?? 0) / 1_000_000
      return 1_000_000_000 + pixels * 100 + br * 1000
    }
    let winner = sources[0]
    let bestScore = -1
    for (const s of sources) {
      const sc = scoreOf(results[`${s.siteKey}::${s.vod_id}`])
      if (sc > bestScore) {
        bestScore = sc
        winner = s
      }
    }
    if (bestScore < 0 || !winner) return
    if (winner.siteKey === siteKey && winner.vod_id === vodId) return
    navigate(`/detail/${encodeURIComponent(winner.siteKey)}/${encodeURIComponent(winner.vod_id)}`)
  }, [compareAllSources, sources, siteKey, vodId, navigate])

  if (loading && !detail) {
    return (
      <div className="page">
        <div className="detail-head">
          <button type="button" className="btn btn-sm" onClick={() => navigate(-1)}>
            <Icon name="chevron-left" size={14} /> 返回
          </button>
          <span className="text-3 fs-12">
            {site?.name ?? siteKey}
            {site?.sourceName ? ` · ${site.sourceName}` : ''}
          </span>
        </div>

        <div className="detail-hero">
          <Poster src={preview?.pic} name={preview?.name ?? ''} className="poster-detail" />
          <div className="detail-info">
            <h1 className="detail-title">
              {preview?.name ?? <span className="skeleton sk-title" />}
            </h1>
            <div className="detail-meta">
              {preview?.score && Number(preview.score) > 0 ? (
                <span className="detail-score">{Number(preview.score).toFixed(1)}</span>
              ) : null}
              {preview?.remarks ? <span className="tag tag-outline">{preview.remarks}</span> : null}
            </div>
            <div className="detail-pending">
              <span className="spin" /> 正在获取线路与剧集…
            </div>
          </div>
        </div>

        <div className="section">
          <div className="section-head">
            <div className="section-title">选集</div>
            <span className="text-3 fs-12">正在获取剧集列表…</span>
          </div>
          <div className="episode-grid">
            {Array.from({ length: 24 }, (_, i) => (
              <span key={i} className="skeleton sk-ep" />
            ))}
          </div>
        </div>
      </div>
    )
  }

  if (error && !detail) {
    return (
      <div className="page">
        <div className="page-head">
          <div>
            <div className="page-title">影片详情</div>
            <div className="page-sub">{site?.name ?? siteKey}</div>
          </div>
        </div>
        <EmptyState
          icon={<Icon name="alert" size={26} />}
          title="获取详情失败"
          desc={error}
          actions={
            <>
              <button type="button" className="btn" onClick={() => navigate(-1)}>
                返回
              </button>
              <Link className="btn" to="/sites">
                检查影视源
              </Link>
            </>
          }
        />
      </div>
    )
  }

  if (!detail) return <div className="page" />

  const meta = [
    detail.vod_year,
    detail.vod_area,
    detail.type_name,
    detail.vod_remarks
  ].filter(Boolean)

  return (
    <div className="page">
      <div className="detail-head">
        <button type="button" className="btn btn-sm" onClick={() => navigate(-1)}>
          <Icon name="chevron-left" size={14} /> 返回
        </button>
        <span className="text-3 fs-12">
          {detail.siteName}
          {site?.sourceName ? ` · ${site.sourceName}` : ''}
        </span>
      </div>

      <div className="detail-hero">
        <Poster src={detail.vod_pic} name={detail.vod_name} className="poster-detail" />
        <div className="detail-info">
          <h1 className="detail-title">{detail.vod_name}</h1>
          <div className="detail-meta">
            {detail.vod_score && Number(detail.vod_score) > 0 ? (
              <span className="detail-score">{Number(detail.vod_score).toFixed(1)}</span>
            ) : null}
            {meta.map((m) => (
              <span key={m} className="tag tag-outline">
                {m}
              </span>
            ))}
          </div>

          {detail.vod_director || detail.vod_actor ? (
            <div className="detail-crew">
              {detail.vod_director ? (
                <div>
                  <span className="text-3">导演</span> {detail.vod_director}
                </div>
              ) : null}
              {detail.vod_actor ? (
                <div>
                  <span className="text-3">主演</span> {detail.vod_actor}
                </div>
              ) : null}
            </div>
          ) : null}

          {detail.vod_content ? (
            <div className={`detail-desc ${descOpen ? 'open' : ''}`}>
              {detail.vod_content}
              <button type="button" className="detail-desc-toggle" onClick={() => setDescOpen((v) => !v)}>
                {descOpen ? '收起' : '展开'}
              </button>
            </div>
          ) : null}

          {detail.lines.length ? (
            <>
              <div className="detail-actions">
                <Link
                  className="btn btn-primary"
                  to={`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${lineIndex}/${previewEpisode?.index ?? 0}`}
                >
                  <Icon name="play" size={15} /> 立即播放
                </Link>
                <button
                  type="button"
                  className={`btn${favorited ? ' btn-ghost' : ''}`}
                  disabled={favoriteBusy}
                  onClick={() => {
                    setFavoriteBusy(true)
                    void toggleFavorite(toFavoriteInput(detail)).finally(() => setFavoriteBusy(false))
                  }}
                >
                  <Icon name="star" size={15} />
                  {favorited ? '已收藏' : '收藏'}
                </button>
                <span className="text-3 fs-12">
                  共 {detail.lines.length} 条线路，{detail.lines.reduce((n, l) => n + l.episodes.length, 0)} 个剧集
                </span>
              </div>

              {previewEpisode ? (
                <MediaPreviewBar
                  episodeName={previewEpisode.name}
                  episodes={line?.episodes ?? []}
                  selectedIndex={previewEpIdx}
                  onSelectEpisode={(idx) => setPreviewEpIdx(idx)}
                  probe={currentProbe}
                  probing={probingUrl === previewEpisode.url}
                  onRefresh={() => void runProbeForUrl(previewEpisode.url, { force: true })}
                  onResolvePage={() =>
                    void runProbeForUrl(previewEpisode.url, { force: true, resolvePage: true })
                  }
                />
              ) : null}
            </>
          ) : (
            <div className="banner banner-warn" style={{ marginTop: 8 }}>
              这个站点没有返回可播放的剧集地址，换一个来源试试。
            </div>
          )}

          {sources.length > 1 ? (
            <div className="detail-alts">
              <span className="text-3 fs-12">还有 {sources.length - 1} 个片源</span>
              <Link className="detail-alts-jump" to="#source-picker" onClick={(e) => {
                e.preventDefault()
                document.getElementById('source-picker')?.scrollIntoView({ behavior: 'smooth', block: 'center' })
              }}>
                在下面选一个片源
              </Link>
            </div>
          ) : null}
        </div>
      </div>

      {sources.length > 1 ? (
        <div className="section" id="source-picker">
          <div className="section-head">
            <div className="section-title">选择片源</div>
            <div className="hstack" style={{ gap: 10 }}>
              <span className="text-3 fs-12">
                同一部影片在 {sources.length} 个站点上都有，点一下换源
              </span>
              <button
                type="button"
                className="btn btn-sm"
                disabled={comparingSources}
                onClick={() => void compareAllSources()}
                title="并发轻量探测全部片源首集的清晰度、文件大小与可直连状态"
              >
                {comparingSources ? <span className="spin" /> : <Icon name="filter" size={13} />}{' '}
                对比各源画质/大小
              </button>
              <button
                type="button"
                className="btn btn-sm btn-primary"
                disabled={comparingSources}
                onClick={() => void pickBestSource()}
                title="自动对比并切换到可直连且清晰度最高的片源"
              >
                <Icon name="sparkle" size={13} /> 优选高清源
              </button>
            </div>
          </div>
          <div className="source-list">
            {sources.map((v) => {
              const active = v.siteKey === siteKey && v.vod_id === vodId
              const k = `${v.siteKey}::${v.vod_id}`
              const sp = sourceProbes[k]
              const isBest = bestSourceKey === k
              const body = (
                <>
                  <span className={`source-icon ${active ? 'on' : ''}`}>
                    <Icon name={active ? 'check' : 'play'} size={14} />
                  </span>
                  <div className="source-main">
                    <div className="source-name">
                      <span className="source-title truncate" title={v.siteName}>
                        {v.siteName}
                      </span>
                      {active ? <span className="tag tag-accent">正在看</span> : null}
                      {isBest ? <span className="tag tag-success">推荐</span> : null}
                    </div>
                    {sp ? (
                      <div className="source-badges">
                        <ProbeCompactBadges probe={sp} />
                      </div>
                    ) : null}
                    <div className="source-sub">
                      {v.vod_remarks || (active ? '当前来源' : '点一下切到这个来源')}
                      {v.vod_name && v.vod_name !== detail.vod_name ? (
                        <span className="source-alias">该源片名：{v.vod_name}</span>
                      ) : null}
                    </div>
                  </div>
                  {active ? null : (
                    <span className="source-go">
                      切换 <Icon name="chevron-right" size={13} />
                    </span>
                  )}
                </>
              )
              return active ? (
                <div key={`${v.siteKey}::${v.vod_id}`} className="source-item active">
                  {body}
                </div>
              ) : (
                <Link
                  key={`${v.siteKey}::${v.vod_id}`}
                  className="source-item"
                  to={`/detail/${encodeURIComponent(v.siteKey)}/${encodeURIComponent(v.vod_id)}`}
                >
                  {body}
                </Link>
              )
            })}
          </div>
        </div>
      ) : null}

      {detail.lines.length ? (
        <div className="section">
          <div className="section-head">
            <div className="section-title">选集</div>
            <button type="button" className="btn btn-sm" onClick={() => setReversed((v) => !v)}>
              <Icon name="filter" size={13} /> {reversed ? '正序' : '倒序'}
            </button>
          </div>

          {detail.lines.length > 1 ? (
            <div className="chips">
              {detail.lines.map((l, i) => {
                const firstUrl = l.episodes[0]?.url
                const lp = firstUrl ? probeMap[firstUrl] : undefined
                return (
                  <button
                    key={`${l.name}-${i}`}
                    type="button"
                    className={`chip ${i === lineIndex ? 'active' : ''}`}
                    onClick={() => {
                      setLineIndex(i)
                      setPreviewEpIdx(0)
                    }}
                  >
                    {l.name}
                    <span className="chip-count">{l.episodes.length}</span>
                    {lp?.ok && lp.qualityLabel ? (
                      <span className="chip-cap-ok">{lp.qualityLabel}</span>
                    ) : lp && !lp.ok ? (
                      <span className="chip-cap-bad">{lp.error ?? '异常'}</span>
                    ) : null}
                  </button>
                )
              })}
            </div>
          ) : null}

          <div className="episode-grid">
            {episodes.map((ep) => (
              <Link
                key={`${ep.index}-${ep.url}`}
                className="episode"
                to={`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${lineIndex}/${ep.index}`}
                title={ep.name}
              >
                {ep.name}
              </Link>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}

function ProbeCompactBadges({ probe }: { probe: MediaProbeInfo }): JSX.Element {
  if (!probe.ok) {
    return (
      <span className="tag tag-danger" title={probe.error ?? '不可播放'}>
        {probe.error ?? '异常'}
      </span>
    )
  }
  if (probe.kind === 'page') {
    return (
      <span className="tag tag-outline" title={probe.sourceNote}>
        网页地址
      </span>
    )
  }
  const sizeText = formatFileSize(probe.sizeBytes, probe.sizeEstimated)
  return (
    <>
      {probe.qualityLabel ? (
        <span
          className="tag tag-success"
          title={probe.width && probe.height ? `${probe.width}×${probe.height}` : probe.qualityLabel}
        >
          {probe.qualityLabel}
          {probe.width && probe.height ? ` (${probe.width}×${probe.height})` : ''}
        </span>
      ) : null}
      {sizeText ? (
        <span className="tag tag-outline" title={probe.sourceNote}>
          {sizeText}
        </span>
      ) : null}
    </>
  )
}

function MediaPreviewBar({
  episodeName,
  episodes,
  selectedIndex,
  onSelectEpisode,
  probe,
  probing,
  onRefresh,
  onResolvePage
}: {
  episodeName: string
  episodes: Array<{ name: string; index: number }>
  selectedIndex: number
  onSelectEpisode: (index: number) => void
  probe?: MediaProbeInfo
  probing: boolean
  onRefresh: () => void
  onResolvePage: () => void
}): JSX.Element {
  const sizeText = probe?.ok ? formatFileSize(probe.sizeBytes, probe.sizeEstimated) : ''
  const bitrateText = probe?.ok ? formatBitrate(probe.bitrate) : ''
  const durationText = probe?.ok ? formatDurationBrief(probe.durationSec) : ''

  return (
    <div className="media-preview" title={probe?.sourceNote ?? '播放前清晰度与文件大小探测'}>
      <div className="media-preview-main">
        <span className="media-preview-label">播放前预览</span>
        {episodes.length > 1 ? (
          <select
            className="media-preview-select"
            value={selectedIndex}
            onChange={(e) => onSelectEpisode(Number(e.target.value) || 0)}
            aria-label="选择要提前查看画质与大小的剧集"
          >
            {episodes.slice(0, 60).map((ep, idx) => (
              <option key={ep.index} value={idx}>
                {ep.name}
              </option>
            ))}
          </select>
        ) : (
          <span className="text-3 fs-12">{episodeName}</span>
        )}

        {probing ? (
          <span className="text-3 fs-12 hstack" style={{ gap: 6 }}>
            <span className="spin" /> 正在检测清晰度与文件大小…
          </span>
        ) : !probe ? (
          <span className="text-3 fs-12">等待检测…</span>
        ) : !probe.ok ? (
          <span className="media-preview-err">
            上游暂不可直连：{probe.error ?? '探测失败'}（可切换线路或下方片源）
          </span>
        ) : probe.kind === 'page' ? (
          <span className="text-2 fs-12">网页播放页（需先解析出视频流后才能获取清晰度与大小）</span>
        ) : (
          <div className="media-preview-metrics">
            {probe.qualityLabel ? (
              <span className="tag tag-success">
                {probe.qualityLabel}
                {probe.width && probe.height ? ` · ${probe.width}×${probe.height}` : ''}
              </span>
            ) : (
              <span className="tag tag-outline" title="该流未提供分辨率头信息，起播后可见真实分辨率">
                清晰度待起播确认
              </span>
            )}
            {sizeText ? (
              <span className="tag tag-accent" title={probe.sizeEstimated ? '基于 HLS 分片抽样/码率估算' : '直链文件头精确大小'}>
                {sizeText}
              </span>
            ) : (
              <span className="tag tag-outline">大小未知</span>
            )}
            {bitrateText ? <span className="text-3 fs-12">{bitrateText}</span> : null}
            {durationText ? <span className="text-3 fs-12">{durationText}</span> : null}
            {probe.sourceNote ? <span className="media-preview-note">({probe.sourceNote})</span> : null}
          </div>
        )}
      </div>

      <div className="media-preview-actions">
        {probe?.kind === 'page' && !probing ? (
          <button type="button" className="btn btn-sm" onClick={onResolvePage}>
            解析并检测
          </button>
        ) : (
          <button type="button" className="btn btn-sm btn-ghost" disabled={probing} onClick={onRefresh}>
            <Icon name="refresh" size={12} /> 重测
          </button>
        )}
      </div>
    </div>
  )
}
