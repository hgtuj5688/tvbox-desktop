import Artplayer from 'artplayer'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Link, useNavigate, useParams } from 'react-router-dom'
import { EmptyState } from '@/components/EmptyState'
import { AiSummary } from '@/components/AiSummary'
import { Poster } from '@/components/Poster'
import { Icon } from '@/components/icons'
import { detailKey, findSourceGroup, useApp } from '@/store/useApp'
import { createArt } from '@/utils/artplayer'
import { isDirectMedia, isHls, pickPlayableLine } from '@/utils/media'

export function Player(): JSX.Element {
  const params = useParams()
  const siteKey = params.siteKey ?? ''
  const vodId = params.vodId ?? ''
  const lineIndex = Number(params.lineIndex ?? 0) || 0
  const epIndex = Number(params.epIndex ?? 0) || 0

  const navigate = useNavigate()
  const sites = useApp((s) => s.sites)
  const details = useApp((s) => s.details)
  const loadDetail = useApp((s) => s.loadDetail)
  const settings = useApp((s) => s.settings)
  const notify = useApp((s) => s.notify)
  const searchResults = useApp((s) => s.search.results)
  const runSearch = useApp((s) => s.runSearch)
  const recordHistory = useApp((s) => s.recordHistory)
  const updateSettings = useApp((s) => s.updateSettings)
  const filterCommentary = settings?.filterCommentary ?? true

  const containerRef = useRef<HTMLDivElement>(null)
  const artRef = useRef<Artplayer | null>(null)

  const [error, setError] = useState('')
  const [loading, setLoading] = useState(true)
  const [hint, setHint] = useState('')
  const [finding, setFinding] = useState(false)
  /** 正在向解析接口换地址 */
  const [resolving, setResolving] = useState(false)
  /** 这一次是靠哪条路换出的地址，或者为什么没换出来 */
  const [resolveNote, setResolveNote] = useState('')
  /** 自动连播：>0 表示正在倒计时，值为剩余秒数 */
  const [autoNextLeft, setAutoNextLeft] = useState(0)

  /**
   * 播放器实例在 effect 里创建，而 effect 的依赖被刻意限制成 url/referer/accent。
   * "播完切下一集"要用的开关、跳转函数都放 ref，effect 只调用 ref.current，
   * 这样改设置或详情异步加载都不会重建播放器、打断正在播的流。
   */
  const autoNextRef = useRef<() => void>(() => {})
  /** 用户本次主动取消了连播（换集后释放） */
  const autoNextCancelled = useRef(false)
  /** 倒计时定时器 */
  const countdownTimerRef = useRef<number | null>(null)
  /** 本集已经处理过一次 ended，防止部分播放器重复派发 */
  const autoNextFired = useRef(false)
  /**
   * 换集不销毁播放器，而是复用实例、热切换地址（art.switchUrl）。
   * 全屏元素正是 Artplayer 的根节点 $player，只要不销毁它，全屏状态就不会丢——
   * 这比销毁后重新 requestFullscreen 可靠得多（后者会被浏览器以缺少用户手势拒绝）。
   * 这里记的是实例创建时的 referer/accent，只有它们变了才真正重建实例。
   */
  const builtWithRef = useRef<{ referer?: string; accent?: string } | null>(null)
  /** 观看记录回调读的「当前这一集」；换集时更新，避免旧闭包记错集号 */
  const currentPlaybackRef = useRef({
    siteKey: '', siteName: '', vodId: '', name: '', pic: undefined as string | undefined,
    lineIndex: 0, epIndex: 0, epName: ''
  })
  const lastSavedRef = useRef(0)
  /**
   * 全屏顶部标题层。真全屏时浏览器只渲染 $player 及其子树，React 树在外层，
   * 所以这个层必须通过 art.layers.add() 加进播放器内部，用 ref 拿到文字节点。
   * 换集复用实例时层不重建，文字靠 applyTitleRef 同步。
   */
  const fullscreenTitleRef = useRef<{ name: HTMLElement; ep: HTMLElement } | null>(null)
  /** 每次渲染都重新赋值，保证闭包里读到的是当前 detail/line/episode */
  const applyTitleRef = useRef<() => void>(() => {})

  const detail = details[detailKey(siteKey, vodId)]
  const site = sites.find((s) => s.key === siteKey)
  const line = detail?.lines[lineIndex]
  const episode = line?.episodes[epIndex]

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

  // 播放器生命周期 & 换集。
  //
  // 关键点：换集不销毁播放器实例。Artplayer 的全屏根节点 $player 一旦被移除，
  // 浏览器就会退出真全屏，而事后重新 requestFullscreen 会被以「缺少用户手势」拒绝。
  // 所以这里复用同一个实例，只把地址热切换过去（art.switchUrl → art.url setter
  // 会重新调用 m3u8 loader，hls.js 可热切换）。只有 referer / accent 变化时
  // （customType 闭包、主题色需要重建）才真正销毁重建。
  //
  // 另外，很多采集站的线路给的不是直链而是分享页地址，先让主进程解析一遍拿到 m3u8。
  useEffect(() => {
    const el = containerRef.current
    if (!el || !episode) return
    setHint('')
    setError('')
    setResolving(false)
    setResolveNote('')
    // 换集时取消上一集残留的连播倒计时
    if (countdownTimerRef.current !== null) {
      window.clearInterval(countdownTimerRef.current)
      countdownTimerRef.current = null
    }
    autoNextCancelled.current = false
    autoNextFired.current = false
    setAutoNextLeft(0)

    let alive = true
    const raw = episode.url

    // 观看记录回调读 ref 里的当前集信息（换集后闭包仍指向老 episode，不能直接捕获）。
    // 用 5 秒节流，否则 timeupdate 每 250ms 触发一次会把 store 和磁盘写爆。
    const save = (force = false): void => {
      const art = artRef.current
      if (!art) return
      const now = Date.now()
      if (!force && now - lastSavedRef.current < 5000) return
      lastSavedRef.current = now
      const cur = currentPlaybackRef.current
      void recordHistory({
        siteKey: cur.siteKey,
        siteName: cur.siteName,
        vodId: cur.vodId,
        name: cur.name,
        pic: cur.pic,
        lineIndex: cur.lineIndex,
        epIndex: cur.epIndex,
        epName: cur.epName,
        position: Math.floor(art.currentTime || 0),
        duration: Number.isFinite(art.duration) ? Math.floor(art.duration) : 0
      })
    }

    /** 真正创建一个新实例（只在首次挂载或 referer/accent 变化时调用） */
    const createInstance = (url: string): void => {
      el.innerHTML = ''
      const art = createArt(el, { url, referer, accent: settings?.accent })
      artRef.current = art
      builtWithRef.current = { referer, accent: settings?.accent }
      art.on('video:error', () => {
        setError('视频加载失败，可能是地址已失效、需要 Referer，或者需要解析接口。')
      })
      art.on('video:timeupdate', () => save())
      art.on('video:pause', () => save(true))
      art.on('video:ended', () => {
        save(true)
        // 连播逻辑放在 ref 里，避免把 settings/next 塞进本 effect 依赖导致重建实例。
        autoNextRef.current()
      })

      // 全屏顶部标题层：直接挂进 $player（真全屏时浏览器只渲染这个子树，
      // React 树在外层看不到）。显隐交给 CSS 跟随控制栏的 class，无需 JS 事件。
      const $title = document.createElement('div')
      $title.className = 'player-fs-title'
      const $name = document.createElement('div')
      $name.className = 'player-fs-title-name'
      const $ep = document.createElement('div')
      $ep.className = 'player-fs-title-ep'
      $title.append($name, $ep)
      art.template.$player.appendChild($title)
      fullscreenTitleRef.current = { name: $name, ep: $ep }
      applyTitleRef.current()
    }

    const boot = async (): Promise<void> => {
      // 先把地址解析成可直接播放的 url
      let playable = raw
      if (!isDirectMedia(raw)) {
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
            playable = r.url
          } else {
            setResolveNote(r.error ?? '没能换出播放地址')
            setError(`这条线路给的不是直链，也没能解析出播放地址：${r.error ?? ''}`)
            return
          }
        } catch (err) {
          if (alive) setError((err as Error).message)
          return
        } finally {
          if (alive) setResolving(false)
        }
      }
      if (!alive) return

      const built = builtWithRef.current
      const canReuse =
        artRef.current !== null && built !== null &&
        built.referer === referer && built.accent === settings?.accent

      if (canReuse) {
        // 换集：复用实例，热切换地址。全屏节点不动，全屏状态得以保留。
        const art = artRef.current!
        try {
          await art.switchUrl(playable)
          // switchUrl 只在「切换前正在播放」时才自动恢复播放；自动连播时上一集
          // 是 ended 状态（playing=false），新集会停住，所以这里补一次显式播放。
          if (alive && !art.playing) void art.play().catch(() => undefined)
        } catch {
          // switchUrl 内部会派发 video:error，上面已统一显示错误，这里不再重复提示
        }
        if (alive) save(true)
      } else {
        createInstance(playable)
        if (alive) save(true)
      }
    }
    void boot()

    return () => {
      alive = false
      // 这里不销毁实例：换集会重跑本 effect，但实例要留着复用。
      // 实例只在组件真正卸载时销毁（见下方 [] effect）。
      if (countdownTimerRef.current !== null) {
        window.clearInterval(countdownTimerRef.current)
        countdownTimerRef.current = null
      }
    }
    // 依赖只留 url / referer / accent：把 detail 的字段放进依赖会让详情加载完成后
    // 重跑本 effect、重复解析地址。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [episode?.url, referer, settings?.accent])

  // 组件卸载时销毁播放器实例（唯一销毁点）
  useEffect(() => {
    return () => {
      const art = artRef.current
      artRef.current = null
      builtWithRef.current = null
      art?.destroy(false)
    }
  }, [])

  // 当前集信息写进 ref，供上面的观看记录回调读取（换集后仍是最新值）
  currentPlaybackRef.current = {
    siteKey,
    siteName: site?.name ?? siteKey,
    vodId,
    name: detail?.vod_name ?? siteKey,
    pic: detail?.vod_pic,
    lineIndex,
    epIndex,
    epName: episode?.name ?? ''
  }

  // 全屏标题文字：换集复用实例时层不重建，靠这个 ref 把最新片名/集名写进去
  applyTitleRef.current = (): void => {
    const nodes = fullscreenTitleRef.current
    if (!nodes) return
    nodes.name.textContent = detail?.vod_name ?? siteKey
    nodes.ep.textContent = `${line?.name ?? ''} · ${episode?.name ?? ''}`.trim()
  }

  // 片名/线路/集名变化时把新文字写进全屏标题层（换集复用实例时层不重建）
  useEffect(() => {
    applyTitleRef.current()
  }, [detail?.vod_name, line?.name, episode?.name])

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
   * 同一部影片的全部片源，用来在播放页直接换源。
   * 当前这条永远排第一个（即使它没出现在搜索结果里）。
   */
  const sources = useMemo(() => {
    if (!detail) return []
    const siteNames = new Map(sites.map((s) => [s.key, s.name]))
    return findSourceGroup(
      searchResults,
      { siteKey, vodId, vodName: detail.vod_name },
      siteNames,
      filterCommentary
    )
  }, [searchResults, detail, siteKey, vodId, sites, filterCommentary])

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

  // 从别的片源切过来时链接只带 /0/0，而第 0 条线路常常是网页分享页。
  // 只在「第 0 线路 + 第 0 集 + 当前地址不是直链」时自动纠一次，
  // 用户自己选的线路不会被改掉。
  const autoFixed = useRef('')
  useEffect(() => {
    if (!detail || lineIndex !== 0 || epIndex !== 0) return
    const key = detailKey(siteKey, vodId)
    if (autoFixed.current === key) return
    if (isDirectMedia(detail.lines[0]?.episodes[0]?.url ?? '')) return
    const better = pickPlayableLine(detail.lines)
    if (better === 0) return
    autoFixed.current = key
    navigate(`/play/${encodeURIComponent(siteKey)}/${encodeURIComponent(vodId)}/${better}/0`, {
      replace: true
    })
  }, [detail, lineIndex, epIndex, siteKey, vodId, navigate])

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

  /** 清掉正在跑的连播倒计时 */
  const stopCountdown = (): void => {
    if (countdownTimerRef.current !== null) {
      window.clearInterval(countdownTimerRef.current)
      countdownTimerRef.current = null
    }
    setAutoNextLeft(0)
  }

  /** 点「取消连播」：本集不再自动切，停在已播完的这一集 */
  const cancelAutoNext = (): void => {
    stopCountdown()
    autoNextCancelled.current = true
  }

  /** 点「立即播放」：跳过剩下的倒计时，马上切下一集 */
  const playNextNow = (): void => {
    stopCountdown()
    if (next >= 0) goTo(next)
  }

  // video:ended 触发时实际执行的逻辑。放在 ref 里供播放器 effect 读取，
  // 这样切换开关/详情刷新都不会进 effect 依赖、不会重建播放器打断播放。
  autoNextRef.current = (): void => {
    if (autoNextFired.current || autoNextCancelled.current) return
    if (!settings?.autoPlayNext) return
    if (next < 0) return
    autoNextFired.current = true

    const delay = Math.max(0, settings?.autoPlayNextDelay ?? 3)
    if (delay === 0) {
      goTo(next)
      return
    }

    let left = delay
    setAutoNextLeft(left)
    countdownTimerRef.current = window.setInterval(() => {
      left -= 1
      if (left <= 0) {
        if (countdownTimerRef.current !== null) {
          window.clearInterval(countdownTimerRef.current)
          countdownTimerRef.current = null
        }
        setAutoNextLeft(0)
        goTo(next)
      } else {
        setAutoNextLeft(left)
      }
    }, 1000)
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
            {autoNextLeft > 0 && next >= 0 ? (
              <div className="player-auto-next">
                <div className="player-auto-next-title">
                  本集已播完 · {autoNextLeft} 秒后播放下一集
                </div>
                <div className="player-auto-next-sub">{episodes[next]?.name ?? ''}</div>
                <div className="player-auto-next-actions">
                  <button type="button" className="btn btn-sm" onClick={cancelAutoNext}>
                    取消连播
                  </button>
                  <button type="button" className="btn btn-sm btn-primary" onClick={playNextNow}>
                    立即播放
                  </button>
                </div>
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
            <button
              type="button"
              className={`btn btn-sm ${settings?.autoPlayNext ? 'btn-primary' : ''}`}
              title="本集播完后是否自动切到下一集"
              onClick={() => void updateSettings({ autoPlayNext: !settings?.autoPlayNext })}
            >
              自动连播 {settings?.autoPlayNext ? '开' : '关'}
            </button>
            <span className="grow" />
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
                    <Link
                      key={`${v.siteKey}/${v.vod_id}`}
                      className="chip chip-source"
                      title={`${title} · 点一下换到这个源`}
                      to={`/play/${encodeURIComponent(v.siteKey)}/${encodeURIComponent(v.vod_id)}/0/0`}
                    >
                      {v.siteName}
                    </Link>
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
