import type { MediaProbeInfo } from '@shared/types'
import { isHttpUrl } from '@shared/liveUrl'
import {
  parseM3u8Text,
  parseVideoResolutionFromBuffer,
  qualityLabelFromSize
} from '@shared/mediaMeta'
import { DEFAULT_UA, matchHeaderRules } from './http'
import { resolvePlayUrl } from './parse'
import { getSettings } from './settings'
import { getParsed, listSources } from './sources'

/**
 * 播放前视频清晰度与文件大小探测服务。
 *
 * 设计原则：
 *   1. 轻量：只拉 m3u8 文本 + 至多 2 个代表分片的 HEAD/Range 头（未拿到分辨率且未加密时最多读 64KB 立即断流），
 *      绝不下载整片；
 *   2. 诚实：能测到精确像素与字节就给精确值，HLS 抽样/码率推算的明确标 `sizeEstimated: true`，
 *      测不到分辨率时不编造清晰度；遇到 HTTP 403/404/超时如实提前告知用户。
 */

const OK_TTL = 30 * 60 * 1000
const FAIL_TTL = 3 * 60 * 1000
const DEFAULT_TIMEOUT_SEC = 8
const MAX_M3U8_BYTES = 2 * 1024 * 1024
const SAMPLE_TS_BYTES = 65536
const MAX_BATCH = 12
const BATCH_CONCURRENCY = 3

const DIRECT_VIDEO_RE = /\.(mp4|mkv|webm|flv|mov|m4v|ts)(\?|$|#)/i
const HLS_URL_RE = /\.m3u8(\?|$|#)/i

const cache = new Map<string, MediaProbeInfo>()
const inflight = new Map<string, Promise<MediaProbeInfo>>()

export interface MediaProbeOptions {
  force?: boolean
  resolvePage?: boolean
  referer?: string
  timeout?: number
}

function isCacheFresh(item: MediaProbeInfo | undefined): boolean {
  if (!item?.at) return false
  return Date.now() - item.at < (item.ok ? OK_TTL : FAIL_TTL)
}

async function buildHeaders(url: string, referer?: string): Promise<Record<string, string>> {
  const settings = await getSettings()
  const rules = (await listSources())
    .filter((s) => s.enabled)
    .flatMap((s) => getParsed(s.id)?.headers ?? [])
  return {
    'User-Agent': settings.userAgent || DEFAULT_UA,
    Accept: '*/*',
    ...(referer ? { Referer: referer } : {}),
    ...matchHeaderRules(url, rules)
  }
}

async function readUpTo(res: Response, maxBytes: number): Promise<Uint8Array> {
  const reader = res.body?.getReader()
  if (!reader) return new Uint8Array(0)
  const chunks: Uint8Array[] = []
  let got = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done || !value) break
      if (got + value.length >= maxBytes) {
        chunks.push(value.subarray(0, maxBytes - got))
        got = maxBytes
        break
      }
      chunks.push(value)
      got += value.length
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  const out = new Uint8Array(got)
  let pos = 0
  for (const c of chunks) {
    out.set(c, pos)
    pos += c.length
  }
  return out
}

function parseContentRangeTotal(header: string | null): number | undefined {
  if (!header) return undefined
  const m = header.match(/bytes\s+\d+-\d+\/(\d+)/i)
  if (!m) return undefined
  const n = Number(m[1])
  return Number.isFinite(n) && n > 0 ? n : undefined
}

function parseContentLength(header: string | null): number | undefined {
  if (!header) return undefined
  const n = Number(header)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit,
  timeoutSec: number
): Promise<Response> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutSec * 1000)
  try {
    return await fetch(url, { ...init, redirect: 'follow', signal: controller.signal })
  } finally {
    clearTimeout(timer)
  }
}

/** 轻量测单个文件/分片的字节大小（先 HEAD，不支持则退 GET Range: bytes=0-0） */
async function probeContentSize(
  url: string,
  headers: Record<string, string>,
  timeoutSec: number
): Promise<{ ok: boolean; status?: number; bytes?: number; contentType?: string; error?: string }> {
  try {
    const head = await fetchWithTimeout(url, { method: 'HEAD', headers }, timeoutSec)
    await head.body?.cancel().catch(() => undefined)
    if (head.ok) {
      const len = parseContentLength(head.headers.get('content-length'))
      if (len) {
        return {
          ok: true,
          status: head.status,
          bytes: len,
          contentType: head.headers.get('content-type') ?? ''
        }
      }
    } else if (head.status === 403 || head.status === 404 || head.status === 410) {
      return { ok: false, status: head.status, error: `HTTP ${head.status}` }
    }
  } catch {
    // 某些 CDN 禁 HEAD，退到 Range
  }

  try {
    const ranged = await fetchWithTimeout(
      url,
      { method: 'GET', headers: { ...headers, Range: 'bytes=0-0' } },
      timeoutSec
    )
    await ranged.body?.cancel().catch(() => undefined)
    if (!ranged.ok && ranged.status !== 206) {
      return { ok: false, status: ranged.status, error: `HTTP ${ranged.status}` }
    }
    const bytes =
      parseContentRangeTotal(ranged.headers.get('content-range')) ??
      parseContentLength(ranged.headers.get('content-length'))
    return {
      ok: true,
      status: ranged.status,
      bytes,
      contentType: ranged.headers.get('content-type') ?? ''
    }
  } catch (err) {
    const e = err as Error
    return {
      ok: false,
      error: e.name === 'AbortError' ? `超时（${timeoutSec}s）` : e.message || '网络错误'
    }
  }
}

/** 读取单分片前 64KB 并尝试解析 H.264 / H.265 真实分辨率（兼容伪装头 TS，服务端忽略 Range 也会在第 64KB 立即断流） */
async function probeTsResolution(
  segUrl: string,
  headers: Record<string, string>,
  timeoutSec: number
): Promise<{ width: number; height: number; codec: 'H.264' | 'H.265' } | null> {
  try {
    const res = await fetchWithTimeout(
      segUrl,
      { method: 'GET', headers: { ...headers, Range: `bytes=0-${SAMPLE_TS_BYTES - 1}` } },
      timeoutSec
    )
    if (!res.ok && res.status !== 206) {
      await res.body?.cancel().catch(() => undefined)
      return null
    }
    const bytes = await readUpTo(res, SAMPLE_TS_BYTES)
    return parseVideoResolutionFromBuffer(bytes)
  } catch {
    return null
  }
}

async function fetchTextLimited(
  url: string,
  headers: Record<string, string>,
  timeoutSec: number
): Promise<{ ok: boolean; status?: number; text: string; contentType: string; finalUrl: string; error?: string }> {
  try {
    const res = await fetchWithTimeout(url, { method: 'GET', headers }, timeoutSec)
    const contentType = res.headers.get('content-type') ?? ''
    const finalUrl = res.url || url
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined)
      return { ok: false, status: res.status, text: '', contentType, finalUrl, error: `HTTP ${res.status}` }
    }
    const raw = await readUpTo(res, MAX_M3U8_BYTES)
    const text = new TextDecoder('utf-8').decode(raw)
    return { ok: true, status: res.status, text, contentType, finalUrl }
  } catch (err) {
    const e = err as Error
    return {
      ok: false,
      text: '',
      contentType: '',
      finalUrl: url,
      error: e.name === 'AbortError' ? `超时（${timeoutSec}s）` : e.message || '网络错误'
    }
  }
}

async function probeHls(
  url: string,
  headers: Record<string, string>,
  timeoutSec: number,
  started: number
): Promise<MediaProbeInfo> {
  const first = await fetchTextLimited(url, headers, timeoutSec)
  if (!first.ok) {
    return {
      url,
      ok: false,
      ms: Date.now() - started,
      kind: 'hls',
      error: first.error ?? '无法读取 m3u8',
      at: Date.now()
    }
  }
  if (!/#EXTM3U/i.test(first.text)) {
    return {
      url,
      ok: false,
      ms: Date.now() - started,
      kind: 'hls',
      error: first.contentType ? `返回的不是 m3u8（${first.contentType.split(';')[0]}）` : '返回的不是有效 m3u8',
      at: Date.now()
    }
  }

  let parsed = parseM3u8Text(first.text, first.finalUrl)
  let width: number | undefined
  let height: number | undefined
  let masterBandwidth: number | undefined
  const notes: string[] = []

  if (parsed.isMaster) {
    const best = parsed.variants[0]
    width = best.width
    height = best.height
    masterBandwidth = best.bandwidth
    if (width && height) notes.push('Master 列表分辨率')
    const sub = await fetchTextLimited(best.url, headers, timeoutSec)
    if (sub.ok && /#EXTM3U/i.test(sub.text)) {
      parsed = parseM3u8Text(sub.text, sub.finalUrl)
    }
  }

  const durationSec = parsed.durationSec > 0 ? Math.round(parsed.durationSec) : undefined
  const segmentCount = parsed.segments.length || undefined

  // 抽样最多 2 个代表分片（避开第 0 片常见片头黑场/广告片）测真实字节大小
  let sizeBytes: number | undefined
  let measuredBitrate: number | undefined
  if (parsed.segments.length) {
    const picks =
      parsed.segments.length >= 6
        ? [parsed.segments[1], parsed.segments[Math.floor(parsed.segments.length / 2)]]
        : [parsed.segments[Math.min(1, parsed.segments.length - 1)]]

    const segSizes = await Promise.all(
      picks.map(async (seg) => {
        const info = await probeContentSize(seg.url, headers, Math.min(timeoutSec, 5))
        return { seg, bytes: info.ok ? info.bytes : undefined }
      })
    )
    const valid = segSizes.filter((s) => s.bytes && s.bytes > 0)
    if (valid.length) {
      const sumBytes = valid.reduce((acc, s) => acc + (s.bytes ?? 0), 0)
      const sumDur = valid.reduce((acc, s) => acc + (s.seg.duration || 0), 0)
      if (sumDur > 0 && durationSec) {
        const bytesPerSec = sumBytes / sumDur
        sizeBytes = Math.round(bytesPerSec * durationSec)
        measuredBitrate = Math.round(bytesPerSec * 8)
        notes.push('分片抽样估算大小')
      } else {
        const avgBytes = sumBytes / valid.length
        sizeBytes = Math.round(avgBytes * parsed.segments.length)
        notes.push('分片均值估算大小')
      }
    }

    // 还没拿到宽高且未加密时，拉单分片前 64KB 解析 H.264/H.265 SPS 真实像素宽高（兼容伪装头 TS）
    if ((!width || !height) && !parsed.encrypted) {
      const sampleSeg = picks[0]
      const res = await probeTsResolution(sampleSeg.url, headers, Math.min(timeoutSec, 5))
      if (res) {
        width = res.width
        height = res.height
        notes.push(`${res.codec} 分片头解析分辨率`)
      }
    }
  }

  // 若分片 HEAD/Range 未返回大小但 master 带了 BANDWIDTH，则退回码率估算
  if (!sizeBytes && masterBandwidth && durationSec) {
    sizeBytes = Math.round((masterBandwidth / 8) * durationSec)
    notes.push('按标称码率估算大小')
  }

  const bitrate = measuredBitrate ?? masterBandwidth
  const qualityLabel = qualityLabelFromSize(width, height)

  return {
    url,
    ok: true,
    ms: Date.now() - started,
    kind: 'hls',
    ...(qualityLabel ? { qualityLabel } : {}),
    ...(width && height ? { width, height } : {}),
    ...(bitrate ? { bitrate } : {}),
    ...(sizeBytes ? { sizeBytes, sizeEstimated: true } : {}),
    ...(durationSec ? { durationSec } : {}),
    ...(segmentCount ? { segmentCount } : {}),
    sourceNote: notes.length ? notes.join(' · ') : parsed.encrypted ? '加密 HLS 流（播放后可见真实分辨率）' : 'HLS 播放列表',
    at: Date.now()
  }
}

async function probeDirect(
  url: string,
  headers: Record<string, string>,
  timeoutSec: number,
  started: number
): Promise<MediaProbeInfo> {
  const head = await probeContentSize(url, headers, timeoutSec)
  if (!head.ok) {
    return {
      url,
      ok: false,
      ms: Date.now() - started,
      kind: 'direct',
      error: head.error ?? '无法访问视频直链',
      at: Date.now()
    }
  }
  return {
    url,
    ok: true,
    ms: Date.now() - started,
    kind: 'direct',
    ...(head.bytes ? { sizeBytes: head.bytes, sizeEstimated: false } : {}),
    sourceNote: head.bytes ? '直链文件头精确大小' : '直链可访问（服务端未返回文件大小）',
    at: Date.now()
  }
}

async function runProbe(url: string, options: MediaProbeOptions): Promise<MediaProbeInfo> {
  const started = Date.now()
  const raw = (url ?? '').trim()
  if (!isHttpUrl(raw)) {
    return {
      url: raw,
      ok: false,
      ms: 0,
      kind: 'unknown',
      error: '不是有效的 HTTP/HTTPS 地址',
      at: Date.now()
    }
  }

  const settings = await getSettings()
  const timeoutSec = options.timeout ?? Math.min(settings.timeout || DEFAULT_TIMEOUT_SEC, DEFAULT_TIMEOUT_SEC)

  let target = raw
  let isHls = HLS_URL_RE.test(target)
  let isDirect = DIRECT_VIDEO_RE.test(target)

  if (!isHls && !isDirect) {
    if (!options.resolvePage) {
      return {
        url: raw,
        ok: true,
        ms: Date.now() - started,
        kind: 'page',
        sourceNote: '网页播放地址，点「解析并检测」后可查看清晰度与大小',
        at: Date.now()
      }
    }
    const resolved = await resolvePlayUrl(raw)
    if (!resolved.ok || !resolved.url) {
      return {
        url: raw,
        ok: false,
        ms: Date.now() - started,
        kind: 'page',
        error: resolved.error ?? '未能从网页地址换出真实视频流',
        at: Date.now()
      }
    }
    target = resolved.url
    isHls = HLS_URL_RE.test(target)
    isDirect = DIRECT_VIDEO_RE.test(target)
  }

  const headers = await buildHeaders(target, options.referer)
  const outcome = isHls
    ? await probeHls(target, headers, timeoutSec, started)
    : isDirect
      ? await probeDirect(target, headers, timeoutSec, started)
      : await probeHls(target, headers, timeoutSec, started)

  return { ...outcome, url: raw }
}

/** 探测单条视频地址的清晰度与文件大小（带内存缓存与并发去重） */
export async function probeMedia(
  url: string,
  options: MediaProbeOptions = {}
): Promise<MediaProbeInfo> {
  const key = (url ?? '').trim()
  if (!key) {
    return { url: '', ok: false, ms: 0, kind: 'unknown', error: '缺少地址', at: Date.now() }
  }
  const cacheKey = `${key}::${options.resolvePage ? '1' : '0'}`
  if (!options.force) {
    const hit = cache.get(cacheKey)
    if (isCacheFresh(hit)) return hit!
  }
  const pending = inflight.get(cacheKey)
  if (pending) return pending

  const task = runProbe(key, options)
    .then((res) => {
      cache.set(cacheKey, res)
      return res
    })
    .finally(() => {
      inflight.delete(cacheKey)
    })

  inflight.set(cacheKey, task)
  return task
}

/** 批量探测多条视频地址（用于多线路 / 多片源画质与大小对比，并发上限 3） */
export async function probeMediaBatch(
  urls: string[],
  options: MediaProbeOptions = {}
): Promise<Record<string, MediaProbeInfo>> {
  const unique = [...new Set(urls.map((u) => (u ?? '').trim()).filter(Boolean))].slice(0, MAX_BATCH)
  const out: Record<string, MediaProbeInfo> = {}
  let cursor = 0
  const worker = async (): Promise<void> => {
    for (;;) {
      const idx = cursor++
      if (idx >= unique.length) return
      const u = unique[idx]
      out[u] = await probeMedia(u, options)
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(BATCH_CONCURRENCY, unique.length) }, () => worker())
  )
  return out
}
