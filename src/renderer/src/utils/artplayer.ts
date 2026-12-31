import Artplayer from 'artplayer'
import Hls from 'hls.js'
import { isHls } from '@/utils/media'

/**
 * Artplayer 的构造被播放页（点播）和直播页共用，所以抽到这里。
 * 最容易踩的坑写在下面 createArt 里。
 */

/** 给 hls.js 的分片请求带上 Referer：不少 CDN 会校验来源 */
function makeM3u8Loader(referer?: string) {
  return function playM3u8(video: HTMLVideoElement, url: string, art: Artplayer): void {
    const host = art as Artplayer & { hls?: Hls }
    if (host.hls) {
      host.hls.destroy()
      host.hls = undefined
    }
    if (Hls.isSupported()) {
      const hls = new Hls({
        maxBufferLength: 30,
        manifestLoadingTimeOut: 15000,
        // 默认 abrEwmaDefaultEstimate 是 500kbps：多档直播会先从最低档起播，
        // 糊着放好几秒才慢慢往上爬。实测公开 IPTV 的 master 播放列表里
        // 多档的虽然只占少数，但档位差距能到 3 倍（691k–2231k），值得起播就给足。
        abrEwmaDefaultEstimate: 4_000_000,
        // 直播断流大多是短暂丢包，多给几次重试
        manifestLoadingMaxRetry: 3,
        levelLoadingMaxRetry: 4,
        fragLoadingMaxRetry: 4,
        xhrSetup: referer
          ? (xhr): void => {
              try {
                xhr.setRequestHeader('Referer', referer)
              } catch {
                /* 某些环境不允许设置，忽略 */
              }
            }
          : undefined
      })
      hls.loadSource(url)
      hls.attachMedia(video)
      host.hls = hls

      hls.on(Hls.Events.MANIFEST_PARSED, (_event, data) => {
        if (data.levels.length < 2) return
        // 挑分辨率最高的那一档（height 优先，其次码率），而不是简单地取最后一档
        let best = 0
        let bestScore = (data.levels[0].height ?? 0) * 1e6 + (data.levels[0].bitrate ?? 0)
        for (let i = 1; i < data.levels.length; i++) {
          const score = (data.levels[i].height ?? 0) * 1e6 + (data.levels[i].bitrate ?? 0)
          if (score > bestScore) {
            best = i
            bestScore = score
          }
        }
        // 用 nextLevel 而不是 currentLevel：currentLevel 会把 ABR 钉死在这一档，
        // nextLevel 只影响下一片，网速跟不上时 ABR 还能自己降回来。
        if (best > 0) hls.nextLevel = best
      })

      let recovered = 0
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return
        // 直播流断线是常态，先自己救两次，救不回来才告诉用户
        if (recovered < 2) {
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) {
            recovered++
            hls.startLoad()
            return
          }
          if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
            recovered++
            hls.recoverMediaError()
            return
          }
        }
        art.notice.show = `播放出错：${data.details}`
      })
      art.on('destroy', () => hls.destroy())
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = url
    } else {
      art.notice.show = '当前环境不支持 HLS 播放'
    }
  }
}

export interface ArtOptions {
  url: string
  referer?: string
  accent?: string
  poster?: string
  /** 直播源通常没有时长/倍速的意义 */
  live?: boolean
  /** 上一集 / 下一集（点播才有），传了才会在底部控制栏加切集按钮 */
  onPrev?: () => void
  onNext?: () => void
  canPrev?: boolean
  canNext?: boolean
}

export function createArt(el: HTMLDivElement, opts: ArtOptions): Artplayer {
  // ArtPlayer 用模块级静态数组 instances 追踪所有实例。换集 / StrictMode 双调
  // 的复杂时序下，旧实例的 destroy 可能没来得及从数组移除，同一个容器再 new
  // 会直接抛 "Cannot mount multiple instances on the same dom element"。这里
  // 防御性清理：同容器上残留的实例先销毁再重建（先收集再逐个 destroy，避免
  // 边遍历边 splice）。
  const Ctor = Artplayer as unknown as { instances?: Artplayer[] }
  const stale = (Ctor.instances ?? []).filter(
    (ins) =>
      (ins as unknown as { template?: { $container?: Element } }).template?.$container === el
  )
  for (const ins of stale) ins.destroy(false)

  // 修复「网页全屏下切屏幕全屏只退网页全屏」：Artplayer 默认 FULLSCREEN_WEB_IN_BODY=true，
  // 网页全屏时把 $player 移到 document.body。切屏幕全屏时 requestFullscreen 成功后，
  // fullscreenchange 回调里 state="fullscreen" 会先退网页全屏、把 $player 移回容器，
  // DOM 位置突变让 Chromium 立即 exitFullscreen —— 表现为全屏没进去、网页全屏也退了。
  // 关掉移动后，网页全屏靠 .art-fullscreen-web 的 position:fixed 铺满（.player-stage
  // 无 transform，fixed 不受其 overflow:hidden 裁剪），切换时不动 DOM，全屏可正常进入。
  ;(Artplayer as unknown as { FULLSCREEN_WEB_IN_BODY?: boolean }).FULLSCREEN_WEB_IN_BODY = false

  const hls = isHls(opts.url)
  const art = new Artplayer({
    container: el,
    url: opts.url,
    // type / customType / poster 都只在有值时才传。
    // Artplayer 的 option 校验器（artplayer.mjs 的 scheme 表）要求这几项必须是字符串，
    // 显式传 undefined 会直接抛 `'option.type' require 'string' type, but got 'undefined'`
    // 或 `'option.poster' ...`，而 React 没有错误边界时会把整棵组件树卸载 —— 整页白屏。
    ...(opts.poster ? { poster: opts.poster } : {}),
    ...(hls ? { type: 'm3u8' as const, customType: { m3u8: makeM3u8Loader(opts.referer) } } : {}),
    autoplay: true,
    volume: 0.8,
    pip: true,
    fullscreen: true,
    fullscreenWeb: true,
    setting: true,
    hotkey: true,
    playbackRate: !opts.live,
    aspectRatio: true,
    miniProgressBar: true,
    airplay: true,
    theme: opts.accent ?? '#2563EB',
    lang: 'zh-CN',
    moreVideoAttr: opts.referer ? { crossOrigin: 'anonymous' } : {}
  })

  // ArtPlayer 内置快捷键（←/→/空格/↑/↓）要「点一下画面」才会激活：它的
  // isFocus 是 document:click 命中的标记，不是 DOM focus。这里创建后直接置为
  // 聚焦态，进页面就能用方向键，不用先点画面。
  ;(art as unknown as { isFocus: boolean }).isFocus = true

  // 底部控制栏加「上一集 / 下一集」：ArtPlayer 是通用播放器没有剧集概念，
  // 全屏时页面布局（player-bar 那一排按钮）被盖住，切集按钮要补到播放器
  // 自己的控制栏里，全屏（应用内 / 屏幕）时鼠标移到底部就能看到。
  if (opts.onPrev || opts.onNext) {
    const skipPrev = '<svg xmlns="http://www.w3.org/2000/svg" height="22" width="22" viewBox="0 0 22 22"><path d="M4 3h2v16H4zm4 8l11 8V3z"/></svg>'
    const skipNext = '<svg xmlns="http://www.w3.org/2000/svg" height="22" width="22" viewBox="0 0 22 22"><path d="M3 19l11-8L3 3v16zm13 0h3V3h-3z"/></svg>'
    // ArtPlayer 的 controls.add 在 option.disable 为 true 时直接不渲染（源码
    // L781 `if (!this.$parent || !this.name || option.disable) return`），做不了
    // 「渲染但禁用」的置灰态；所以这里始终渲染，不可用时用透明度表示不可点。
    art.controls.add({
      name: 'prev-episode',
      position: 'left',
      html: skipPrev,
      tooltip: '上一集',
      click: () => opts.onPrev?.()
    })
    art.controls.add({
      name: 'next-episode',
      position: 'left',
      html: skipNext,
      tooltip: '下一集',
      click: () => opts.onNext?.()
    })
    // ArtPlayer 的 Control.add 没有 return super.add()，返回值恒为 undefined，
    // 拿不到按钮引用；按它给按钮生成的 `art-control-{name}` class 反查。
    const prevBtn = el.querySelector<HTMLElement>('.art-control-prev-episode')
    const nextBtn = el.querySelector<HTMLElement>('.art-control-next-episode')
    if (prevBtn && opts.canPrev === false) prevBtn.style.opacity = '0.35'
    if (nextBtn && opts.canNext === false) nextBtn.style.opacity = '0.35'
  }

  // 全屏快捷键：F = 应用内全屏（网页全屏，fullscreenWeb，视频铺满窗口盖住
  // 侧栏顶栏）；Enter = 屏幕全屏（真正的全屏，浏览器原生 requestFullscreen，
  // 视频铺满整个显示器）；Esc 退出。
  // 输入框 / 可编辑区域里打字时不抢快捷键（如 AI 总结的提问框）。
  const onKey = (e: KeyboardEvent): void => {
    const target = e.target as HTMLElement | null
    const tag = target?.tagName?.toUpperCase() ?? ''
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target?.isContentEditable) return
    if (e.key === 'f' || e.key === 'F') {
      e.preventDefault()
      art.fullscreenWeb = !art.fullscreenWeb
    } else if (e.key === 'Enter') {
      e.preventDefault()
      // 用 document.fullscreenElement 直接判断，避免 art.fullscreen 的 getter
      // 在 Electron 里读到 fullscreenchange 事件同步前的旧值。
      if (document.fullscreenElement) {
        art.fullscreen = false
      } else {
        art.fullscreen = true
      }
    } else if (e.key === 'Escape') {
      e.preventDefault()
      art.fullscreenWeb = false
      art.fullscreen = false
    }
  }
  art.on('keydown', onKey)

  return art
}
