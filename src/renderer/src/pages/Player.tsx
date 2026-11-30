import Artplayer from 'artplayer'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams, useSearchParams } from 'react-router-dom'
import { EmptyState } from '@/components/EmptyState'
import { AiSummary } from '@/components/AiSummary'
import { Poster } from '@/components/Poster'
import { Icon } from '@/components/icons'
import { detailKey, findSourceGroup, useApp } from '@/store/useApp'
import type { ActivePlaySession } from '@/store/useApp'
import { createArt } from '@/utils/artplayer'
import { isDirectMedia, pickPlayableLine } from '@/utils/media'
import { formatBitrate, formatFileSize, qualityLabelFromSize, srtToVtt } from '@shared/mediaMeta'
import type { MediaProbeInfo } from '@shared/types'

const SKIP_CHOICES = [0, 30, 60, 90, 120, 150]

export function Player({
  session,
  active = true
}: {
  session?: ActivePlaySession
  active?: boolean
}): JSX.Element {
  const params = useParams()
  const [searchParams] = useSearchParams()
  const siteKey = session?.siteKey ?? params.siteKey ?? ''
  const vodId = session?.vodId ?? params.vodId ?? ''
  const lineIndex = session ? session.lineIndex : Number(params.lineIndex ?? 0) || 0
  const epIndex = session ? session.epIndex : Number(params.epIndex ?? 0) || 0
  const resumeSecParam = session ? session.resumeSec : Number(searchParams.get('t') ?? 0) || 0

  const navigate = useNavigate()
  const sites = useApp((s) => s.sites)
  const details = useApp((s) => s.details)
  const loadDetail = useApp((s) => s.loadDetail)
  const settings = useApp((s) => s.settings)
  const updateSettings = useApp((s) => s.updateSettings)
  const updateActivePlayMeta = useApp((s) => s.updateActivePlayMeta)
  const notify = useApp((s) => s.notify)
  const searchResults = useApp((s) => s.search.results)
  const browseResults = useApp((s) => s.browse.results)
  const runSearch = useApp((s) => s.runSearch)
  const recordHistory = useApp((s) => s.recordHistory)
  const filterCommentary = settings?.filterCommentary ?? true
  const autoSwitchSource = settings?.autoSwitchSource ?? true
  const skipIntro = settings?.skipIntro ?? 0
  const skipOutro = settings?.skipOutro ?? 0

  const containerRef = useRef<HTMLDivElement>(null)
  const artRef = useRef<Artplayer | null>(null)
  const subInputRef = useRef<HTMLInputElement>(null)
  const subTrackUrlRef = useRef<string>('')
  /** 记录离开播放页前是否正在播放，切回时自动恢复 */
  const wasPlayingRef = useRef(false)
  /** 记录本次观影过程中已播放失败的片源，避免自动换源死循环 */
  const failedSourcesRef = useRef<Set<string>>(new Set())
  const autoSwitchCountRef = useRef(0)
  /** 播放器重建 effect 只依赖 url，会闭包捕获旧值；这些会变又不该重建播放器的量走 ref 取最新 */
  const playCtxRef = useRef<{ tryAutoSwitch: (reason: string) => boolean; skipIntro: number; skipOutro: number }>(null!)

  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [hint, setHint] = useState('')
  const [finding, setFinding] = useState(false)
  const [subtitleName, setSubtitleName] = useState('')
  /** 正在向解析接口换地址 */
  const [resolving, setResolving] = useState(false)
  /** 这一次是靠哪条路换出的地址，或者为什么没换出来 */
  const [resolveNote, setResolveNote] = useState('')
  /** 当前播放集的清晰度与文件大小信息（命中详情页缓存或实时探测 + video 元数据校对） */
  const [mediaInfo, setMediaInfo] = useState<MediaProbeInfo | null>(null)
  const [decodedSize, setDecodedSize] = useState<{ w: number; h: number } | null>(null)

  const detail = details[detailKey(siteKey, vodId)]
  const site = sites.find((s) => s.key === siteKey)
  const line = detail?.lines[lineIndex]
  const episode = line?.episodes[epIndex]

  const crossResults = useMemo(() => {
    const hasSite = (rs: typeof searchResults): boolean => rs.some((r) => r.siteKey === siteKey)
    if (hasSite(searchResults)) return searchResults
    if (hasSite(browseResults)) return browseResults
    return searchResults
  }, [searchResults, browseResults, siteKey])

  const referer = useMemo(() => {
    const api = site?.api ?? ''
    if (!/^https?:\/\//i.test(api)) return undefined
    try {
      return `${new URL(api).origin}/`
    } catch {
      return undefined
    }
  }, [site?.api])

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError('')
    loadDetail(siteKey, vodId)
      .then(() => {
        if (alive) setLoading(false)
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

  // 换集时重建播放器实例：Artplayer 的 url 不支持热切换 hls 流。
  //
  // 很多采集站的线路给的不是直链，而是一个分享页地址（素博的 subyun 线路就是
  // https://play.xluuss.com/play/nelOoxJd 这种）。这种地址直接丢给 Artplayer 只会报错，
  // 所以先让主进程解析一遍：它通常自己读一遍那个页面就能拿到 m3u8，读不出来才问解析接口。
  useEffect(() => {
    const el = containerRef.current
    if (!el || !episode) return
    el.innerHTML = ''
    setHint('')
    setError('')
    setResolving(false)
    setResolveNote('')
    setMediaInfo(null)
    setDecodedSize(null)

    let alive = true
    let art: Artplayer | null = null
    let lastSaved = 0
    const raw = episode.url

    // 观看记录：进播放页就先记一条（position 0），之后由 timeupdate 定时刷新进度。
    // 用 15 秒节流（暂停/换集/结束时仍强制立即落盘），避免频繁写盘与刷新 store。
    const save = (force = false): void => {
      if (!art) return
      const now = Date.now()
      if (!force && now - lastSaved < 15000) return
      lastSaved = now
      void recordHistory({
        siteKey,
        siteName: site?.name ?? siteKey,
        vodId,
        name: detail?.vod_name ?? siteKey,
        pic: detail?.vod_pic,
        lineIndex,
        epIndex,
        epName: episode.name,
        position: Math.floor(art.currentTime || 0),
        duration: Number.isFinite(art.duration) ? Math.floor(art.duration) : 0
      })
    }

    const mount = (url: string): void => {
      art = createArt(el, { url, referer, accent: settings?.accent })
      artRef.current = art
      let seekApplied = false
      let outroTriggered = false

      void window.api.player
        .probe(url, { referer })
        .then((info) => {
          if (alive) setMediaInfo(info)
        })
        .catch(() => undefined)

      art.on('video:loadedmetadata', () => {
        if (!alive || !art?.video) return
        const v = art.video
        // 恢复上次记忆的音量与倍速
        if (typeof settings?.playerVolume === 'number') {
          v.volume = Math.max(0, Math.min(1, settings.playerVolume))
        }
        if (typeof settings?.playerRate === 'number' && settings.playerRate >= 0.5 && settings.playerRate <= 3) {
          v.playbackRate = settings.playerRate
        }
        const w = v.videoWidth
        const h = v.videoHeight
        if (w > 0 && h > 0) setDecodedSize({ w, h })
        // 播放成功后清零自动换源计数
        autoSwitchCountRef.current = 0

        if (!seekApplied && Number.isFinite(v.duration) && v.duration > 30) {
          seekApplied = true
          if (initialResumeSec > 3 && initialResumeSec < v.duration - 10) {
            v.currentTime = initialResumeSec
            const mm = Math.floor(initialResumeSec / 60)
            const ss = String(Math.floor(initialResumeSec % 60)).padStart(2, '0')
            setHint(`已自动续播至 ${mm}:${ss}`)
          } else if (playCtxRef.current.skipIntro > 0 && v.duration > playCtxRef.current.skipIntro + 30) {
            v.currentTime = playCtxRef.current.skipIntro
            setHint(`已自动跳过片头 ${playCtxRef.current.skipIntro} 秒`)
          }
        }
      })

      let prefTimer: number | null = null
      const persistPrefs = (): void => {
        if (!art?.video) return
        if (prefTimer) window.clearTimeout(prefTimer)
        prefTimer = window.setTimeout(() => {
          if (!art?.video) return
          void updateSettings({
            playerVolume: Number(art.video.volume.toFixed(2)),
            playerRate: art.video.playbackRate
          })
        }, 600)
      }
      art.on('video:volumechange', persistPrefs)
      art.on('video:ratechange', persistPrefs)

      art.on('video:error', () => {
        if (!alive) return
        if (playCtxRef.current.tryAutoSwitch('加载失败')) return
        setError('视频加载失败，可能是地址已失效、需要 Referer，或者需要解析接口。')
      })
      save(true)
      art.on('video:timeupdate', () => {
        save()
        const skipOutro = playCtxRef.current.skipOutro
        if (!alive || !art?.video || outroTriggered || skipOutro <= 0) return
        const v = art.video
        const totalEps = detail?.lines[lineIndex]?.episodes.length ?? 0
        if (
          epIndex + 1 < totalEps &&
          Number.isFinite(v.duration) &&
          v.duration > skipOutro + 60 &&
          v.duration - v.currentTime <= skipOutro
        ) {
          outroTriggered = true
          notify(`片尾剩余 ${skipOutro} 秒，自动播放下一集`, 'info')
          navigate(
            `/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${lineIndex}/${epIndex + 1}`
          )
        }
      })
      art.on('video:pause', () => save(true))
      art.on('video:ended', () => {
        save(true)
        const totalEps = detail?.lines[lineIndex]?.episodes.length ?? 0
        if (alive && epIndex + 1 < totalEps) {
          navigate(
            `/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${lineIndex}/${epIndex + 1}`
          )
        }
      })
    }

    const boot = async (): Promise<void> => {
      if (isDirectMedia(raw)) {
        mount(raw)
        return
      }
      setResolving(true)
      try {
        const r = await window.api.parse.resolve(raw)
        if (!alive) return
        if (r.ok) {
          setResolveNote(
            r.direct
              ? '这个地址本来就是直链'
              : `「${r.parseName ?? '解析接口'}」换出了播放地址 · ${r.ms}ms`
          )
          mount(r.url)
        } else {
          setResolveNote(r.error ?? '没能换出播放地址')
          if (!playCtxRef.current.tryAutoSwitch('解析失败')) {
            setError(`这条线路给的不是直链，也没能解析出播放地址：${r.error ?? ''}`)
          }
        }
      } catch (err) {
        if (alive && !playCtxRef.current.tryAutoSwitch('解析异常')) setError((err as Error).message)
      } finally {
        if (alive) setResolving(false)
      }
    }
    void boot()

    return () => {
      alive = false
      artRef.current = null
      art?.destroy(false)
      if (subTrackUrlRef.current) {
        URL.revokeObjectURL(subTrackUrlRef.current)
        subTrackUrlRef.current = ''
      }
      setSubtitleName('')
    }
    // 依赖只留 url / referer / accent：把 detail 的字段放进依赖会让详情加载完成后
    // 重建播放器实例，正在播的流会被打断。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [episode?.url, referer, settings?.accent])

  const openExternal = useCallback(async (): Promise<void> => {
    if (!episode) return
    try {
      const result = await window.api.player.open(
        episode.url,
        `${detail?.vod_name ?? ''} ${episode.name}`.trim()
      )
      notify(`已交给外部播放器：${result.player.split(/[\\/]/).pop()}`, 'success')
    } catch (err) {
      notify((err as Error).message, 'danger')
    }
  }, [episode, detail?.vod_name, notify])

  /** 把地址丢给系统默认浏览器 / 下载器 */
  const openInBrowser = useCallback(async (): Promise<void> => {
    if (!episode) return
    try {
      await window.api.openExternal(episode.url)
      notify('已用系统默认浏览器打开这个地址', 'success')
    } catch (err) {
      notify((err as Error).message, 'danger')
    }
  }, [episode, notify])

  /**
   * 同一部影片的全部片源，用来在播放页直接换源（兼容搜索页与分类浏览页）。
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

  /** 切到另一个同名片源并携带当前集号与秒数，实现跨源无缝续播 */
  const switchToSource = useCallback(
    (targetSiteKey: string, targetVodId: string, replace = false): void => {
      const curSec = Math.floor(artRef.current?.currentTime || resumeSecParam || 0)
      const q = new URLSearchParams()
      if (curSec > 3) q.set('t', String(curSec))
      if (epIndex > 0) q.set('ep', String(epIndex))
      const qs = q.toString() ? `?${q.toString()}` : ''
      navigate(
        `/play/${encodeURIComponent(targetSiteKey)}/${encodeURIComponent(targetVodId)}/0/${epIndex}${qs}`,
        { replace }
      )
    },
    [epIndex, navigate, resumeSecParam]
  )

  /** 尝试自动切到下一个未失败的片源（最多自动切换 2 次防止死循环） */
  const tryAutoSwitch = useCallback(
    (reason: string): boolean => {
      if (!autoSwitchSource || sources.length <= 1 || autoSwitchCountRef.current >= 2) return false
      failedSourcesRef.current.add(detailKey(siteKey, vodId))
      const next = sources.find((s) => !failedSourcesRef.current.has(detailKey(s.siteKey, s.vod_id)))
      if (!next) return false
      autoSwitchCountRef.current += 1
      notify(`${site?.name ?? siteKey} ${reason}，已自动切换至「${next.siteName}」`, 'warn')
      switchToSource(next.siteKey, next.vod_id, true)
      return true
    },
    [autoSwitchSource, sources, siteKey, vodId, site?.name, notify, switchToSource]
  )

  // 每次渲染把最新值塞进 ref，供只依赖 url 的播放器 effect 在事件回调里读取，
  // 这样「找其它片源」后自动换源、播放中改跳片头/片尾都能即时生效，又不打断正在播的流。
  playCtxRef.current = { tryAutoSwitch, skipIntro, skipOutro }

  /** 查同部剧当前集历史续播秒数（优先采用换源带来的 ?t 参数）。
   *  只在挂载/换集时取一次快照，不订阅 history，避免播放中每 15 秒刷新历史导致整页重渲染。 */
  const initialResumeSec = useMemo(() => {
    if (resumeSecParam > 3) return resumeSecParam
    for (const g of useApp.getState().history) {
      const hit = g.items.find(
        (i) => i.siteKey === siteKey && i.vodId === vodId && i.epIndex === epIndex
      )
      if (hit && hit.position > 5 && (!hit.duration || hit.position < hit.duration - 15)) {
        return hit.position
      }
    }
    return 0
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resumeSecParam, siteKey, vodId, epIndex])

  /** 挂入本地外挂字幕（支持 .srt / .vtt） */
  const applySubtitleFile = useCallback(
    async (file: File | undefined): Promise<void> => {
      if (!file) return
      const video = artRef.current?.video
      if (!video) {
        notify('播放器尚未就绪，稍后再加载字幕', 'warn')
        return
      }
      try {
        const text = await file.text()
        const vtt = srtToVtt(text)
        if (subTrackUrlRef.current) URL.revokeObjectURL(subTrackUrlRef.current)
        const blobUrl = URL.createObjectURL(new Blob([vtt], { type: 'text/vtt;charset=utf-8' }))
        subTrackUrlRef.current = blobUrl
        // 清理旧的外挂字幕轨
        video.querySelectorAll('track[data-ext-sub="1"]').forEach((t) => t.remove())
        const track = document.createElement('track')
        track.kind = 'subtitles'
        track.label = file.name
        track.srclang = 'zh'
        track.src = blobUrl
        track.default = true
        track.dataset.extSub = '1'
        video.appendChild(track)
        for (let i = 0; i < video.textTracks.length; i++) {
          video.textTracks[i].mode = i === video.textTracks.length - 1 ? 'showing' : 'disabled'
        }
        setSubtitleName(file.name)
        setHint(`已加载外挂字幕：${file.name}`)
      } catch (err) {
        notify(`字幕加载失败：${(err as Error).message}`, 'danger')
      }
    },
    [notify]
  )

  const clearSubtitle = useCallback((): void => {
    const video = artRef.current?.video
    video?.querySelectorAll('track[data-ext-sub="1"]').forEach((t) => t.remove())
    if (subTrackUrlRef.current) {
      URL.revokeObjectURL(subTrackUrlRef.current)
      subTrackUrlRef.current = ''
    }
    setSubtitleName('')
  }, [])

  /** 直接打开播放页（没走过搜索）时，按片名现搜一次来找其它片源 */
  const findSources = useCallback(async (): Promise<void> => {
    if (!detail?.vod_name) return
    setFinding(true)
    try {
      await runSearch(detail.vod_name)
    } finally {
      setFinding(false)
    }
  }, [detail?.vod_name, runSearch])

  // 从别的片源切过来时，自动选可直连线路并保持原集号与续播秒数
  const autoFixed = useRef('')
  useEffect(() => {
    if (!detail) return
    const key = `${detailKey(siteKey, vodId)}::${lineIndex}::${epIndex}`
    if (autoFixed.current === key) return
    const targetLine =
      lineIndex === 0 && !isDirectMedia(detail.lines[0]?.episodes[0]?.url ?? '')
        ? pickPlayableLine(detail.lines)
        : lineIndex
    const lineEps = detail.lines[targetLine]?.episodes ?? []
    const clampedEp = lineEps.length ? Math.min(epIndex, lineEps.length - 1) : 0
    if (targetLine === lineIndex && clampedEp === epIndex) return
    autoFixed.current = key
    const qs = resumeSecParam > 3 ? `?t=${resumeSecParam}` : ''
    navigate(
      `/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${targetLine}/${clampedEp}${qs}`,
      { replace: true }
    )
  }, [detail, lineIndex, epIndex, siteKey, vodId, navigate, resumeSecParam])

  // 把当前片名、集名与封面同步给侧栏「正在播放」快捷卡片
  useEffect(() => {
    if (!detail) return
    updateActivePlayMeta({
      title: detail.vod_name,
      epName: episode?.name ?? `第 ${epIndex + 1} 集`,
      pic: detail.vod_pic
    })
  }, [detail, episode?.name, epIndex, updateActivePlayMeta])

  // Keep-Alive 显隐切换：切到设置/其它页时暂停并保留原缓冲和进度，切回来立刻恢复播放
  useEffect(() => {
    const v = artRef.current?.video
    if (!v) return
    if (!active) {
      wasPlayingRef.current = !v.paused && !v.ended
      if (!v.paused) v.pause()
    } else if (wasPlayingRef.current) {
      wasPlayingRef.current = false
      void v.play().catch(() => undefined)
    }
  }, [active])

  // 回到激活态或切换片源/剧集时同步一条观看历史（即使复用同一视频地址或保活未重建也能准确落盘）
  useEffect(() => {
    if (!active || !detail || !episode) return
    const v = artRef.current?.video
    void recordHistory({
      siteKey,
      siteName: site?.name ?? siteKey,
      vodId,
      name: detail.vod_name,
      pic: detail.vod_pic,
      lineIndex,
      epIndex,
      epName: episode.name,
      position: Math.floor(v?.currentTime || 0),
      duration: v && Number.isFinite(v.duration) ? Math.floor(v.duration) : 0
    })
  }, [active, siteKey, site?.name, vodId, lineIndex, epIndex, detail?.vod_name, detail?.vod_pic, episode?.name, recordHistory])

  // 播放页快捷键：仅在播放页可见激活时响应，避免切到设置/分类浏览时误触
  useEffect(() => {
    if (!active) return
    const onKey = (e: KeyboardEvent): void => {
      const tag = (e.target as HTMLElement | null)?.tagName
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
      const art = artRef.current
      const v = art?.video
      if (!art || !v) return
      if (e.code === 'Space') {
        e.preventDefault()
        if (v.paused) void v.play()
        else v.pause()
      } else if (e.key === 'ArrowRight') {
        e.preventDefault()
        v.currentTime = Math.min(v.duration || v.currentTime + 10, v.currentTime + 10)
      } else if (e.key === 'ArrowLeft') {
        e.preventDefault()
        v.currentTime = Math.max(0, v.currentTime - 10)
      } else if (e.key === 'ArrowUp') {
        e.preventDefault()
        v.volume = Math.min(1, Number((v.volume + 0.1).toFixed(2)))
      } else if (e.key === 'ArrowDown') {
        e.preventDefault()
        v.volume = Math.max(0, Number((v.volume - 0.1).toFixed(2)))
      } else if (e.key.toLowerCase() === 'f' && !e.ctrlKey && !e.metaKey) {
        e.preventDefault()
        art.fullscreen = !art.fullscreen
      } else if (e.key.toLowerCase() === 'n' && !e.ctrlKey && !e.metaKey) {
        const totalEps = detail?.lines[lineIndex]?.episodes.length ?? 0
        if (epIndex + 1 < totalEps) {
          e.preventDefault()
          navigate(
            `/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${lineIndex}/${epIndex + 1}`
          )
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [active, detail, lineIndex, epIndex, siteKey, vodId, navigate])

  // 当前线路放不了、但另一条线路看起来是直链时，给一个一键切换的入口。
  // 这个 useMemo 必须在下面任何提前 return 之前，否则会打乱 hooks 顺序。
  const direct = isDirectMedia(episode?.url ?? '')
  const betterLine = useMemo(() => {
    if (direct || !detail) return -1
    const i = pickPlayableLine(detail.lines)
    return i !== lineIndex && isDirectMedia(detail.lines[i]?.episodes[0]?.url ?? '') ? i : -1
  }, [direct, detail, lineIndex])

  if (loading && !detail) {
    return (
      <div className="page">
        <div className="detail-loading">
          <span className="spin" />
          正在准备播放…
        </div>
      </div>
    )
  }

  if (error && !detail) {
    return (
      <div className="page">
        <EmptyState
          icon={<Icon name="alert" size={26} />}
          title="无法播放"
          desc={error}
          actions={
            <button type="button" className="btn" onClick={() => navigate(-1)}>
              返回
            </button>
          }
        />
      </div>
    )
  }

  if (!detail || !episode) {
    return (
      <div className="page">
        <EmptyState
          icon={<Icon name="screen-off" size={26} />}
          title="找不到这一集"
          desc="线路或剧集可能已经变更，回到详情页重新选择。"
          actions={
            <Link
              className="btn btn-primary"
              to={`/detail/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}`}
            >
              回到详情页
            </Link>
          }
        />
      </div>
    )
  }

  const episodes = line?.episodes ?? []
  const prev = epIndex > 0 ? epIndex - 1 : -1
  const next = epIndex < episodes.length - 1 ? epIndex + 1 : -1
  const goTo = (index: number): void => {
    navigate(
      `/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${lineIndex}/${index}`
    )
  }

  return (
    <div className="page page-player">
      <div className="detail-head">
        <button type="button" className="btn btn-sm" onClick={() => navigate(-1)}>
          <Icon name="chevron-left" size={14} /> 返回
        </button>
        <span className="detail-title-inline" title={detail.vod_name}>
          {detail.vod_name}
        </span>
        <span className="text-3 fs-12">
          {line?.name} · {episode.name}
        </span>
        {(() => {
          const w = decodedSize?.w ?? mediaInfo?.width
          const h = decodedSize?.h ?? mediaInfo?.height
          const q = qualityLabelFromSize(w, h) ?? mediaInfo?.qualityLabel
          const sz = mediaInfo?.ok ? formatFileSize(mediaInfo.sizeBytes, mediaInfo.sizeEstimated) : ''
          const br = mediaInfo?.ok ? formatBitrate(mediaInfo.bitrate) : ''
          if (!q && !sz) return null
          return (
            <span className="player-media-badges" title={mediaInfo?.sourceNote ?? ''}>
              {q ? (
                <span className="tag tag-success">
                  {q}
                  {w && h ? ` · ${w}×${h}` : ''}
                </span>
              ) : null}
              {sz ? <span className="tag tag-outline">{sz}</span> : null}
              {br ? <span className="text-3 fs-12">{br}</span> : null}
            </span>
          )
        })()}
      </div>

      <div className="player-layout">
        <div className="player-main">
          <div className="player-stage">
            <div ref={containerRef} className="player-stage-inner" />
            {resolving ? (
              <div className="player-stage-note">
                <span className="spin" />
                这条线路给的不是直链，正在换播放地址…
              </div>
            ) : null}
          </div>

          {!resolving && resolveNote ? (
            <div className="player-note">
              <Icon name="info" size={13} />
              {resolveNote}
            </div>
          ) : null}

          <div className="player-bar">
            <button
              type="button"
              className="btn btn-sm"
              disabled={prev < 0}
              onClick={() => goTo(prev)}
            >
              <Icon name="chevron-left" size={13} /> 上一集
            </button>
            <button
              type="button"
              className="btn btn-sm"
              disabled={next < 0}
              onClick={() => goTo(next)}
            >
              下一集 <Icon name="chevron-right" size={13} />
            </button>
            {sources.length > 1 ? (
              <button
                type="button"
                className="btn btn-sm"
                title="保留当前集数与秒数，快速切到下一个片源"
                onClick={() => {
                  const idx = sources.findIndex((s) => s.siteKey === siteKey && s.vod_id === vodId)
                  const target = sources[(idx + 1) % sources.length]
                  if (target) switchToSource(target.siteKey, target.vod_id)
                }}
              >
                <Icon name="refresh" size={13} /> 换下一源
              </button>
            ) : null}
            <button
              type="button"
              className={`chip ${autoSwitchSource ? 'active' : ''}`}
              title="开启后若当前片源播放失败，自动切换下一个可用同名片源"
              onClick={() => void updateSettings({ autoSwitchSource: !autoSwitchSource })}
            >
              自动换源
            </button>

            <label className="player-skip-ctl" title="每集开播自动跳过片头秒数">
              <span>跳片头</span>
              <select
                value={skipIntro}
                onChange={(e) => void updateSettings({ skipIntro: Number(e.target.value) || 0 })}
              >
                {SKIP_CHOICES.map((sec) => (
                  <option key={sec} value={sec}>
                    {sec ? `${sec}s` : '关'}
                  </option>
                ))}
              </select>
            </label>
            <label className="player-skip-ctl" title="距片尾剩余指定秒数时自动播下一集">
              <span>跳片尾</span>
              <select
                value={skipOutro}
                onChange={(e) => void updateSettings({ skipOutro: Number(e.target.value) || 0 })}
              >
                {SKIP_CHOICES.map((sec) => (
                  <option key={sec} value={sec}>
                    {sec ? `${sec}s` : '关'}
                  </option>
                ))}
              </select>
            </label>

            <span className="grow" />

            <input
              ref={subInputRef}
              type="file"
              accept=".srt,.vtt"
              style={{ display: 'none' }}
              onChange={(e) => {
                void applySubtitleFile(e.target.files?.[0])
                e.target.value = ''
              }}
            />
            <button
              type="button"
              className={`btn btn-sm${subtitleName ? ' btn-primary' : ''}`}
              title={subtitleName ? `当前字幕：${subtitleName}（点击更换）` : '加载本地 .srt / .vtt 外挂字幕'}
              onClick={() => subInputRef.current?.click()}
            >
              <Icon name="file" size={13} /> {subtitleName ? '已挂字幕' : '外挂字幕'}
            </button>
            {subtitleName ? (
              <button type="button" className="btn btn-sm btn-ghost" onClick={clearSubtitle} title="移除外挂字幕">
                ×
              </button>
            ) : null}
            <button type="button" className="btn btn-sm" onClick={() => void openExternal()}>
              <Icon name="external" size={13} /> 外部播放器
            </button>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                void navigator.clipboard.writeText(episode.url).then(
                  () => setHint('地址已复制到剪贴板'),
                  () => setHint('复制失败，可以手动选中下面的地址')
                )
              }}
            >
              <Icon name="link" size={13} /> 复制地址
            </button>
          </div>

          {error ? <div className="banner banner-danger">{error}</div> : null}

          {!direct && betterLine >= 0 ? (
            <div className="banner banner-info">
              这条线路放不出来时，可以试试
              <Link
                to={`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${betterLine}/0`}
              >
                「{detail.lines[betterLine].name}」
              </Link>
            </div>
          ) : null}

          {hint ? <div className="banner banner-info">{hint}</div> : null}

          <button
            type="button"
            className="player-url mono"
            title={`点击用系统默认浏览器打开：\n${episode.url}`}
            onClick={() => void openInBrowser()}
          >
            <span className="player-url-text">{episode.url}</span>
            <span className="player-url-go">
              <Icon name="external" size={12} />
              浏览器打开
            </span>
          </button>

          {/* key 带上集号：换集时直接重建组件，总结结果不会串到下一集 */}
          <AiSummary
            key={`${siteKey}/${vodId}/${lineIndex}/${epIndex}`}
            hasKey={(settings?.ai?.apiKey ?? '').trim().length > 0}
            getVideo={() => artRef.current?.video ?? null}
            input={{
              vodName: detail.vod_name,
              typeName: detail.type_name,
              year: detail.vod_year,
              area: detail.vod_area,
              actor: detail.vod_actor,
              director: detail.vod_director,
              score: detail.vod_score,
              remarks: detail.vod_remarks,
              content: detail.vod_content,
              epName: episode.name,
              epIndex,
              epTotal: episodes.length,
              lineName: line?.name
            }}
          />
        </div>

        <aside className="player-side">
          <div className="player-side-head">
            <Poster src={detail.vod_pic} name={detail.vod_name} className="poster-side" />
            <div>
              <div className="player-side-title">{detail.vod_name}</div>
              <div className="text-3 fs-12">{line?.name}</div>
              <div className="text-3 fs-12">
                第 {epIndex + 1} / {episodes.length} 集
              </div>
            </div>
          </div>

          <div className="player-sources">
            <div className="player-side-label">
              <span>片源</span>
              {sources.length > 1 ? (
                <span className="text-3 fs-12">{sources.length} 个</span>
              ) : null}
            </div>
            {sources.length > 1 ? (
              <div className="source-chips">
                {sources.map((v) => {
                  const active = v.siteKey === siteKey && v.vod_id === vodId
                  const title = v.vod_name && v.vod_name !== detail.vod_name
                    ? `${v.siteName}（该源片名：${v.vod_name}）`
                    : v.siteName
                  return active ? (
                    <span
                      key={`${v.siteKey}/${v.vod_id}`}
                      className="chip chip-source active"
                      title={`${title} · 正在看`}
                    >
                      <Icon name="check" size={12} />
                      {v.siteName}
                    </span>
                  ) : (
                    <button
                      key={`${v.siteKey}/${v.vod_id}`}
                      type="button"
                      className="chip chip-source"
                      title={`${title} · 点一下换到这个源并继承当前进度`}
                      onClick={() => switchToSource(v.siteKey, v.vod_id)}
                    >
                      {v.siteName}
                    </button>
                  )
                })}
              </div>
            ) : (
              <div className="player-sources-empty">
                <span className="text-3 fs-12">只找到这一个片源</span>
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={finding}
                  onClick={() => void findSources()}
                >
                  {finding ? <span className="spin" /> : <Icon name="search" size={13} />} 找其它片源
                </button>
              </div>
            )}
          </div>

          <div className="player-episodes">
            {episodes.map((ep) => (
              <button
                key={`${ep.index}-${ep.url}`}
                type="button"
                className={`episode episode-sm ${ep.index === epIndex ? 'active' : ''}`}
                onClick={() => goTo(ep.index)}
                title={ep.name}
              >
                {ep.name}
              </button>
            ))}
          </div>
        </aside>
      </div>
    </div>
  )
}
