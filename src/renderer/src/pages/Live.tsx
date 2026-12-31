import type { LiveChannelEntry, LiveFavorite, LiveHealth, LiveRecent } from '@shared/types'
import { isHttpUrl, isRoomUrl, roomPlatform } from '@shared/liveUrl'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { NavLink } from 'react-router-dom'
import { EmptyState } from '@/components/EmptyState'
import { Icon } from '@/components/icons'
import { useApp } from '@/store/useApp'
import { createArt } from '@/utils/artplayer'

type HealthMap = Record<string, LiveHealth>

/** 一个频道整体的线路状态 */
interface ChannelHealth {
  ok: number
  dead: number
  unknown: number
}

function healthOf(urls: string[], table: HealthMap): ChannelHealth {
  let ok = 0
  let dead = 0
  let unknown = 0
  for (const u of urls) {
    if (!isHttpUrl(u)) {
      unknown++
      continue
    }
    const h = table[u]
    if (!h) unknown++
    else if (h.ok) ok++
    else dead++
  }
  return { ok, dead, unknown }
}

export function Live(): JSX.Element {
  const live = useApp((s) => s.live)
  const liveLoading = useApp((s) => s.liveLoading)
  const loadLive = useApp((s) => s.loadLive)
  const settings = useApp((s) => s.settings)
  const sources = useApp((s) => s.sources)
  const notify = useApp((s) => s.notify)

  const [group, setGroup] = useState<string>('')
  const [kw, setKw] = useState('')
  const [picked, setPicked] = useState<LiveChannelEntry | null>(null)
  const [lineIndex, setLineIndex] = useState(0)
  // 每点一次频道就加一，用来触发「把播放器拉回视野」那个 effect。
  // 不能拿 picked 当依赖：重复点同一个频道时 picked 的引用没变，effect 不会再跑。
  const [pickSeq, setPickSeq] = useState(0)

  // 线路体检表：url -> 结果。用来优先播活的线路、把死频道藏起来
  const [health, setHealth] = useState<HealthMap>({})
  const [showDead, setShowDead] = useState(false)
  const [probing, setProbing] = useState(false)
  const [picking, setPicking] = useState(false)
  /** 已经交给主进程探过的地址，避免每次切分组都重探一遍 */
  const warmedRef = useRef<Set<string>>(new Set())

  // 收藏 / 最近观看 / 只看可用 / 全量体检
  const [favorites, setFavorites] = useState<LiveFavorite[]>([])
  const [recent, setRecent] = useState<LiveRecent[]>([])
  const [onlyAlive, setOnlyAlive] = useState(false)
  const [fullProbing, setFullProbing] = useState(false)
  /** 后台自动全量体检中（一进页面就渐进探完所有线路） */
  const [autoFull, setAutoFull] = useState(false)
  /** 进页面时只恢复一次「上次看的频道」，避免体检表刷新导致反复重放 */
  const restoredRef = useRef(false)

  const stageWrapRef = useRef<HTMLDivElement | null>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const artRef = useRef<ReturnType<typeof createArt> | null>(null)

  const liveSourceCount = sources.reduce((sum, s) => sum + s.liveCount, 0)

  useEffect(() => {
    void loadLive()
  }, [loadLive])

  // 读收藏和最近观看（挂在 localStorage 里，进页面拉一次）
  useEffect(() => {
    void window.api.live.favorites().then(setFavorites).catch(() => undefined)
    void window.api.live.recent().then(setRecent).catch(() => undefined)
  }, [])

  const groups = live?.groups ?? []

  // 跨分组扁平化：搜索、排序、收藏、恢复上次都用它
  const allChannels = useMemo(() => groups.flatMap((g) => g.channels), [groups])

  // 收藏的频道：按 name 从当前频道列表里找回实体（换订阅后同名照样对得上）
  const favChannels = useMemo(() => {
    const byName = new Map(allChannels.map((c) => [c.name, c]))
    return favorites
      .map((f) => byName.get(f.name))
      .filter((c): c is LiveChannelEntry => Boolean(c))
  }, [favorites, allChannels])

  // 「我的收藏」置顶分组，其余保持原样
  const displayGroups = useMemo(() => {
    if (!favChannels.length) return groups
    return [{ name: '我的收藏', channels: favChannels }, ...groups]
  }, [groups, favChannels])

  // 收藏名集合，用于频道卡片上的星标点亮
  const favNames = useMemo(() => new Set(favorites.map((f) => f.name)), [favorites])

  // 最近观看：按 name 映射回当前频道实体，失效的（已不在列表）自动跳过
  const recentChannels = useMemo(() => {
    const byName = new Map(allChannels.map((c) => [c.name, c]))
    return recent.map((r) => byName.get(r.name)).filter((c): c is LiveChannelEntry => Boolean(c))
  }, [recent, allChannels])

  // 频道列表换了（重新拉取过）就把「探过」的记录清掉，并把上次的体检结果读回来
  useEffect(() => {
    warmedRef.current = new Set()
    void window.api.live
      .health()
      .then(setHealth)
      .catch(() => undefined)
  }, [live])

  // 分组默认落在第一个（频道最多的那个原始分组）
  useEffect(() => {
    if (!groups.length) return
    if (group && displayGroups.some((g) => g.name === group)) return
    setGroup(groups[0].name)
  }, [groups, displayGroups, group])

  const channels = useMemo(() => {
    const word = kw.trim().toLowerCase()
    if (word) return allChannels.filter((c) => c.name.toLowerCase().includes(word))
    if (!group) return allChannels
    return displayGroups.find((g) => g.name === group)?.channels ?? []
  }, [displayGroups, allChannels, group, kw])

  /** 某条线路的体检结果，用来在切线路的 chip 上打点 */
  const urlHealth = useCallback(
    (target: string): LiveHealth | undefined => (isHttpUrl(target) ? health[target] : undefined),
    [health]
  )

  const probe = useCallback(
    async (urls: string[], options?: { force?: boolean }): Promise<HealthMap | null> => {
      if (!urls.length) return null
      try {
        const next = await window.api.live.probe(urls, options)
        setHealth(next)
        return next
      } catch (err) {
        notify(`线路体检失败：${(err as Error).message}`, 'danger')
        return null
      }
    },
    [notify]
  )

  /**
   * 后台预热：公开直播源里死链很多，与其等用户一条条点，不如一进分组就悄悄
   * 把它们试出来 —— 死频道自动沉下去，能播的线路在点开前就标好。
   * 只预热前 60 个频道，否则「地方频道」一个分组 247 个会探很久。
   */
  const warm = useCallback(
    async (list: LiveChannelEntry[]): Promise<void> => {
      const urls = [...new Set(list.flatMap((c) => c.urls.map((u) => u.url)))]
        .filter(isHttpUrl)
        .filter((u) => !warmedRef.current.has(u))
      if (!urls.length) return
      for (const u of urls) warmedRef.current.add(u)
      setProbing(true)
      try {
        // 主进程单次上限 60 条，这里再分小批，避免把同一条 CDN 打限速
        for (let i = 0; i < urls.length; i += 30) {
          const next = await probe(urls.slice(i, i + 30))
          if (!next) break
        }
      } finally {
        setProbing(false)
      }
    },
    [probe]
  )

  useEffect(() => {
    if (!channels.length) return
    const timer = setTimeout(() => void warm(channels.slice(0, 60)), 400)
    return () => clearTimeout(timer)
  }, [channels, warm])

  // 后台自动全量体检：一进页面就慢慢把全部线路探完，不用手动点。
  // 分批 + 批间延迟，不抢前台渲染，也不把同一条 CDN 打限速。
  // warmedRef 去重 —— 上面 warm 已经标记过的（当前分组前 60）会自动跳过。
  useEffect(() => {
    if (!allChannels.length) return
    const allUrls = [...new Set(allChannels.flatMap((c) => c.urls.map((u) => u.url)))].filter(isHttpUrl)
    const pending = allUrls.filter((u) => !warmedRef.current.has(u))
    if (!pending.length) return
    let cancelled = false
    let idx = 0
    let timer: ReturnType<typeof setTimeout> | null = null

    const step = async (): Promise<void> => {
      if (cancelled) return
      if (idx >= pending.length) {
        setAutoFull(false)
        return
      }
      const batch = pending.slice(idx, idx + 30)
      for (const u of batch) warmedRef.current.add(u)
      idx += 30
      const next = await probe(batch)
      if (!next || cancelled) {
        setAutoFull(false)
        return
      }
      timer = setTimeout(() => void step(), 300)
    }

    setAutoFull(true)
    const start = setTimeout(() => void step(), 800)
    return () => {
      cancelled = true
      clearTimeout(start)
      if (timer) clearTimeout(timer)
    }
  }, [allChannels, probe])

  const rawUrl = picked?.urls[lineIndex]?.url ?? ''

  const [resolved, setResolved] = useState<{ url: string; referer: string; line?: string } | null>(null)
  const [resolving, setResolving] = useState(false)
  const [resolveError, setResolveError] = useState('')
  const [retrySeq, setRetrySeq] = useState(0)

  // 房间号频道（huya:// / douyin://）没有现成地址，点开时才去平台换。
  // 换出来的地址带防盗链参数，只能当场用，所以不做任何缓存。
  useEffect(() => {
    if (!rawUrl) {
      setResolved(null)
      setResolveError('')
      setResolving(false)
      return
    }
    if (!isRoomUrl(rawUrl)) {
      setResolved({ url: rawUrl, referer: '' })
      setResolveError('')
      setResolving(false)
      return
    }
    let cancelled = false
    setResolving(true)
    setResolved(null)
    setResolveError('')
    void window.api.live
      .resolve(rawUrl)
      .then((r) => {
        if (!cancelled) setResolved(r)
      })
      .catch((err: Error) => {
        if (!cancelled) setResolveError(err.message)
      })
      .finally(() => {
        if (!cancelled) setResolving(false)
      })
    return () => {
      cancelled = true
    }
  }, [rawUrl, retrySeq])

  const url = resolved?.url ?? ''

  // 播放器事件处理里要读到「最新一次选择」，而播放器实例只在 url 变化时重建，
  // 用 ref 兜住，免得同一条地址被两条线路共用时拿到过期的 lineIndex。
  const latestRef = useRef({ picked, lineIndex })
  useEffect(() => {
    latestRef.current = { picked, lineIndex }
  }, [picked, lineIndex])

  // 换频道/换线路时重建播放器实例 —— Artplayer 的 url 不支持热切换 hls 流
  useEffect(() => {
    const el = stageRef.current
    if (!el || !url) return
    el.innerHTML = ''
    const art = createArt(el, {
      url,
      referer: resolved?.referer || undefined,
      accent: settings?.accent,
      live: true
    })
    artRef.current = art
    art.on('video:error', () => {
      const { picked: cur, lineIndex: idx } = latestRef.current
      const total = cur?.urls.length ?? 0
      // 这条拉不起来就自己换下一条 —— 这正是「很多都不能观看」的地方，
      // 不该让人一条条手动试
      if (cur && idx + 1 < total) {
        setLineIndex(idx + 1)
        notify(`这条线路拉不起来，已自动换到第 ${idx + 2} / ${total} 条`, 'warn')
        return
      }
      art.notice.show = '这个频道拉流失败，换一条线路试试'
    })
    return () => {
      artRef.current = null
      art.destroy(false)
    }
  }, [url, resolved?.referer, settings?.accent, notify])

  /** 点频道：先挑一条体检通过的线路，没有就当场探一遍 */
  const play = useCallback(
    async (channel: LiveChannelEntry): Promise<void> => {
      setPicked(channel)
      setPickSeq((n) => n + 1)
      // 记录最近观看（点开就算），返回值直接刷新顶部横条
      void window.api.live
        .recordRecent({ name: channel.name, group: channel.group })
        .then(setRecent)
        .catch(() => undefined)

      const known = channel.urls.findIndex((u) => isHttpUrl(u.url) && health[u.url]?.ok)
      if (known >= 0) {
        setLineIndex(known)
        return
      }
      setLineIndex(0)

      const urls = channel.urls.map((u) => u.url).filter(isHttpUrl)
      if (!urls.length) return
      setPicking(true)
      try {
        const next = await probe(urls)
        const hit = next ? channel.urls.findIndex((u) => next[u.url]?.ok) : -1
        if (hit > 0) setLineIndex(hit)
        else if (next && hit < 0) {
          notify(`${channel.name}：${urls.length} 条线路都没拉起来，可以换一个频道试试`, 'warn')
        }
      } finally {
        setPicking(false)
      }
    },
    [health, notify, probe]
  )

  // 记忆上次看的频道：一进页面就恢复到最近一次点开的那个（只恢复一次）
  useEffect(() => {
    if (restoredRef.current) return
    if (!allChannels.length || !recent.length || !recent[0]) return
    const ch = allChannels.find((c) => c.name === recent[0].name)
    if (ch) {
      restoredRef.current = true
      void play(ch)
    }
  }, [allChannels, recent, play])

  // 把播放器拉回视野。频道多的时候（「地方频道」一个分组就有 247 个），
  // 点列表靠下的频道时播放器早就滚出屏幕了，不拉回来就只看得到声音。
  // block:'nearest' 在播放器本来就在视野里时不做任何滚动，所以不用自己算可见性。
  useEffect(() => {
    if (!pickSeq) return
    stageWrapRef.current?.scrollIntoView({ behavior: 'smooth', block: 'nearest' })
  }, [pickSeq])

  const openExternal = useCallback(async (): Promise<void> => {
    if (!picked || !url) return
    try {
      await window.api.player.open(url, picked.name)
    } catch (err) {
      notify(`打开外部播放器失败：${(err as Error).message}`, 'danger')
    }
  }, [picked, url, notify])

  const copyUrl = useCallback(async (): Promise<void> => {
    if (!url) return
    await navigator.clipboard.writeText(url)
    notify('播放地址已复制', 'success')
  }, [url, notify])

  const recheck = useCallback(async (): Promise<void> => {
    await window.api.live.clearHealth()
    warmedRef.current = new Set()
    setHealth({})
    const list = channels.slice(0, 60)
    notify(`正在重新体检 ${list.length} 个频道…`, 'info')
    await warm(list)
    notify('体检完成', 'success')
  }, [channels, warm, notify])

  /** 每个直播源已确认可用的频道数 / 频道总数，用来一眼看出哪些源能打 */
  const sourceQuality = useMemo(() => {
    const map = new Map<string, { total: number; ok: number }>()
    for (const c of allChannels) {
      for (const u of c.urls) {
        const e = map.get(u.source) ?? { total: 0, ok: 0 }
        e.total++
        if (health[u.url]?.ok) e.ok++
        map.set(u.source, e)
      }
    }
    return [...map.entries()].sort((a, b) => b[1].total - a[1].total)
  }, [allChannels, health])

  /** 已确认可用的频道总数（全量） */
  const aliveCount = useMemo(
    () => allChannels.filter((c) => healthOf(c.urls.map((u) => u.url), health).ok > 0).length,
    [allChannels, health]
  )

  /** 全量体检：把当前频道列表里所有 http 线路都探一遍（不做 60 个限制） */
  const fullProbe = useCallback(async (): Promise<void> => {
    const urls = [...new Set(allChannels.flatMap((c) => c.urls.map((u) => u.url)))].filter(isHttpUrl)
    if (!urls.length) return
    setFullProbing(true)
    try {
      for (let i = 0; i < urls.length; i += 30) {
        const next = await probe(urls.slice(i, i + 30), { force: true })
        if (!next) break
      }
      notify('全量体检完成', 'success')
    } finally {
      setFullProbing(false)
    }
  }, [allChannels, probe, notify])

  const toggleFav = useCallback(
    async (ch: LiveChannelEntry): Promise<void> => {
      try {
        const next = await window.api.live.toggleFavorite({ name: ch.name, group: ch.group, logo: ch.logo })
        setFavorites(next)
      } catch (err) {
        notify(`收藏失败：${(err as Error).message}`, 'danger')
      }
    },
    [notify]
  )

  /**
   * 判定不可用 = 所有能探的线路都探过且全挂、又没有房间号线路可试。
   * 还没探过的频道一律照常显示 —— 体检是后台慢慢做的，不能让界面闪来闪去。
   */
  const { visible, hidden } = useMemo(() => {
    const alive: LiveChannelEntry[] = []
    const dead: LiveChannelEntry[] = []
    for (const c of channels) {
      const h = healthOf(
        c.urls.map((u) => u.url),
        health
      )
      if (h.ok === 0 && h.unknown === 0) dead.push(c)
      else alive.push(c)
    }
    // 可用优先：确认能播的排前面，还没探过的居中（死频道已单独沉底）
    alive.sort((a, b) => {
      const ha = healthOf(a.urls.map((u) => u.url), health)
      const hb = healthOf(b.urls.map((u) => u.url), health)
      const ra = ha.ok > 0 ? 0 : 1
      const rb = hb.ok > 0 ? 0 : 1
      if (ra !== rb) return ra - rb
      return a.name.localeCompare(b.name, 'zh-CN')
    })
    return { visible: alive, hidden: dead }
  }, [channels, health])

  const shown = useMemo(() => {
    if (onlyAlive) return visible.filter((c) => healthOf(c.urls.map((u) => u.url), health).ok > 0)
    if (showDead) return channels
    return visible
  }, [onlyAlive, visible, channels, showDead, health])

  if (!liveSourceCount && !live?.total) {
    return (
      <div className="page">
        <div className="page-head">
          <div>
            <div className="page-title">电视直播</div>
            <div className="page-sub">来自配置源 lives 字段的直播频道</div>
          </div>
        </div>
        <EmptyState
          icon={<Icon name="live" size={26} />}
          title="当前配置里没有直播源"
          desc="你添加的配置文件中 lives 字段为空。换一个包含直播的配置源，或在配置文件里补上 lives 后再同步。"
          actions={
            <NavLink to="/settings" className="btn btn-primary">
              管理配置源
            </NavLink>
          }
        />
      </div>
    )
  }

  const failed = live?.sources.filter((s) => s.error) ?? []
  const channelCount = allChannels.length

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="page-title">电视直播</div>
          <div className="page-sub">
            {liveLoading
              ? '正在拉取频道列表…'
              : `${groups.length} 个分组 · ${channelCount} 个频道${aliveCount ? ` · ${aliveCount} 个已确认可用` : ''} · 来自 ${live?.sources.length ?? 0} 个直播源`}
          </div>
        </div>
        <div className="page-actions">
          {probing || fullProbing || autoFull ? (
            <span className="page-actions-note">
              <span className="spin" />
              {autoFull && !fullProbing ? '后台体检中…' : '正在体检线路…'}
            </span>
          ) : null}
          <button
            type="button"
            className="btn btn-ghost"
            disabled={probing || fullProbing || liveLoading}
            onClick={() => void recheck()}
          >
            <Icon name="check" size={14} />
            体检线路
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={fullProbing || autoFull || probing || liveLoading}
            onClick={() => void fullProbe()}
            title="把当前频道列表里所有线路都探一遍（含已探过的），用于统计可用率"
          >
            {fullProbing ? <span className="spin" /> : <Icon name="sparkle" size={14} />}
            全量体检
          </button>
          <button
            type="button"
            className="btn btn-ghost"
            disabled={liveLoading}
            onClick={() => void loadLive(true)}
          >
            {liveLoading ? <span className="spin" /> : <Icon name="refresh" size={14} />}
            重新拉取
          </button>
        </div>
      </div>

      {failed.length ? (
        <div className="banner banner-warn">
          {failed.length} 个直播源没拉到频道：{failed.map((s) => s.name).join('、')}
          <br />
          <span className="text-3 fs-12">{failed[0].error}</span>
        </div>
      ) : null}

      {sourceQuality.length ? (
        <div className="live-source-quality">
          {sourceQuality.map(([src, q]) => {
            const state = q.total > 0 && q.ok === q.total ? 'ok' : q.ok === 0 ? 'bad' : 'mid'
            return (
              <span
                key={src}
                className="chip chip-source"
                title={`${src}：${q.ok}/${q.total} 个频道已确认可用`}
              >
                <span className={`dot ${state}`} />
                {src} {q.ok}/{q.total}
              </span>
            )
          })}
        </div>
      ) : null}

      {live && !live.total ? (
        <EmptyState
          icon={<Icon name="live" size={26} />}
          title="直播源里没有解析出频道"
          desc="可能是源已失效，或者用的是本站还不支持的格式。点右上角「重新拉取」再试一次。"
        />
      ) : null}

      {live?.total ? (
        <div className="live-layout">
          <aside className="live-groups">
            <div className="live-search">
              <Icon name="search" size={14} />
              <input
                className="input"
                placeholder="搜频道名"
                value={kw}
                onChange={(e) => setKw(e.target.value)}
              />
            </div>
            <div className="live-group-list">
              {displayGroups.map((g) => (
                <button
                  type="button"
                  key={g.name}
                  className={`live-group${!kw && g.name === group ? ' active' : ''}`}
                  onClick={() => {
                    setKw('')
                    setGroup(g.name)
                  }}
                >
                  <span className="grow truncate">{g.name}</span>
                  <span className="live-group-count">{g.channels.length}</span>
                </button>
              ))}
            </div>
          </aside>

          <div className="live-main">
            {picked ? (
              <div className="live-stage-wrap" ref={stageWrapRef}>
                <div className="live-stage-head">
                  <span className="live-stage-name">{picked.name}</span>
                  <span className="tag tag-outline">{picked.group}</span>
                  {picked.urls.length > 1 ? (
                    <span className="source-chips">
                      {picked.urls.map((u, i) => {
                        const h = urlHealth(u.url)
                        return (
                          <button
                            type="button"
                            key={u.url}
                            className={`chip chip-source${i === lineIndex ? ' active' : ''}`}
                            title={h ? `${u.url}（${h.ok ? `正常 ${h.ms}ms` : h.error}）` : u.url}
                            onClick={() => setLineIndex(i)}
                          >
                            {i === lineIndex ? <Icon name="check" size={12} /> : null}
                            {h ? <span className={`dot ${h.ok ? 'ok' : 'bad'}`} /> : null}
                            {u.source}
                          </button>
                        )
                      })}
                    </span>
                  ) : null}
                  <span className="grow" />
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={!url}
                    onClick={() => void openExternal()}
                  >
                    <Icon name="external" size={13} />
                    外部播放器
                  </button>
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    disabled={!url}
                    onClick={() => void copyUrl()}
                  >
                    <Icon name="link" size={13} />
                    复制地址
                  </button>
                </div>
                {resolveError ? (
                  <div className="live-stage live-stage-msg">
                    <Icon name="alert" size={22} />
                    <div className="live-stage-msg-title">换不到播放地址</div>
                    <div className="live-stage-msg-desc">{resolveError}</div>
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      onClick={() => setRetrySeq((n) => n + 1)}
                    >
                      <Icon name="refresh" size={13} />
                      重试
                    </button>
                  </div>
                ) : resolving ? (
                  <div className="live-stage live-stage-msg">
                    <span className="spin" />
                    <div className="live-stage-msg-desc">
                      正在向{roomPlatform(rawUrl) ?? '平台'}换播放地址…
                    </div>
                  </div>
                ) : picking ? (
                  <div className="live-stage live-stage-msg">
                    <span className="spin" />
                    <div className="live-stage-msg-desc">正在挑一条能用的线路…</div>
                  </div>
                ) : (
                  <div className="live-stage" ref={stageRef} />
                )}
                <div className="player-url mono" title={url || rawUrl}>
                  <span className="player-url-text">{url || rawUrl}</span>
                </div>
              </div>
            ) : null}

            {recentChannels.length ? (
              <div className="live-recent">
                <span className="live-recent-title">
                  <Icon name="clock" size={13} />
                  最近观看
                </span>
                <div className="live-recent-list">
                  {recentChannels.slice(0, 8).map((c) => (
                    <button
                      type="button"
                      key={c.name}
                      className="chip chip-source"
                      title={c.group}
                      onClick={() => void play(c)}
                    >
                      {c.name}
                    </button>
                  ))}
                </div>
              </div>
            ) : null}

            <div className="live-channels-head">
              <span>
                共 {channels.length} 个频道
                {hidden.length ? ` · ${hidden.length} 个没探到可用线路` : ''}
              </span>
              <span className="grow" />
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={() => setOnlyAlive((v) => !v)}
                title="只显示已确认能播的频道"
              >
                {onlyAlive ? <Icon name="check" size={13} /> : <Icon name="filter" size={13} />}
                只看可用
              </button>
              {hidden.length || showDead ? (
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  onClick={() => setShowDead((v) => !v)}
                >
                  {showDead ? `隐藏这 ${hidden.length} 个不可用` : `显示 ${hidden.length} 个不可用`}
                </button>
              ) : null}
            </div>

            <div className="live-channels">
              {shown.map((c) => {
                const h = healthOf(
                  c.urls.map((u) => u.url),
                  health
                )
                const dead = h.ok === 0 && h.unknown === 0
                const isFav = favNames.has(c.name)
                return (
                  <button
                    type="button"
                    key={`${c.group}::${c.name}`}
                    className={`live-channel${picked?.name === c.name ? ' active' : ''}${dead ? ' is-dead' : ''}`}
                    title={h.ok ? `${h.ok} 条线路已确认可用` : undefined}
                    onClick={() => void play(c)}
                  >
                    <span
                      role="button"
                      tabIndex={0}
                      className={`live-fav${isFav ? ' on' : ''}`}
                      title={isFav ? '取消收藏' : '收藏'}
                      onClick={(e) => {
                        e.stopPropagation()
                        void toggleFav(c)
                      }}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter' || e.key === ' ') {
                          e.preventDefault()
                          e.stopPropagation()
                          void toggleFav(c)
                        }
                      }}
                    >
                      <Icon name="star" size={14} filled={isFav} />
                    </span>
                    <span className="live-channel-name truncate">{c.name}</span>
                    {dead ? (
                      <span className="live-channel-lines live-channel-dead">不可用</span>
                    ) : c.urls.length > 1 ? (
                      <span className="live-channel-lines">
                        {h.ok ? `${h.ok}/${c.urls.length} 线` : `${c.urls.length} 线`}
                      </span>
                    ) : null}
                  </button>
                )
              })}
              {!shown.length ? (
                <div className="field-hint">
                  {kw
                    ? '没有匹配的频道。'
                    : onlyAlive
                      ? '还没探到可用频道，可以先点右上角「全量体检」。'
                      : hidden.length
                        ? `这个分组下 ${hidden.length} 个频道都没探到可用线路，可以点上面的「显示」看看。`
                        : '这个分组下没有频道。'}
                </div>
              ) : null}
            </div>
          </div>
        </div>
      ) : null}
    </div>
  )
}
