/**
 * 播放前视频清晰度、码率与文件大小的解析和格式化工具（纯函数，主/渲染进程共用）。
 */

/**
 * 按真实像素宽高归类清晰度标签。
 * 兼顾 16:9 标准画幅与 2.35:1 宽银幕电影（例如 1920x800 属于 1080P 宽银幕，1080x468 接近 540P/480P）。
 */
export function qualityLabelFromSize(width?: number, height?: number): string | undefined {
  const w = Number(width) || 0
  const h = Number(height) || 0
  if (w <= 0 && h <= 0) return undefined
  if (w >= 3800 || h >= 2100) return '4K'
  if (w >= 2500 || h >= 1400) return '2K'
  if (w >= 1800 || h >= 1000) return '1080P'
  if (w >= 1200 || h >= 700) return '720P'
  if (w >= 840 || h >= 460) return '480P'
  return '360P'
}

export function formatFileSize(bytes?: number, estimated = false): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return ''
  const prefix = estimated ? '约 ' : ''
  const gb = bytes / (1024 * 1024 * 1024)
  if (gb >= 1) return `${prefix}${gb.toFixed(2)} GB`
  const mb = bytes / (1024 * 1024)
  if (mb >= 1) return `${prefix}${mb >= 100 ? Math.round(mb) : mb.toFixed(1)} MB`
  const kb = bytes / 1024
  return `${prefix}${Math.max(1, Math.round(kb))} KB`
}

export function formatBitrate(bps?: number): string {
  if (!bps || !Number.isFinite(bps) || bps <= 0) return ''
  if (bps >= 1_000_000) return `${(bps / 1_000_000).toFixed(1)} Mbps`
  return `${Math.max(1, Math.round(bps / 1000))} Kbps`
}

export function formatDurationBrief(sec?: number): string {
  if (!sec || !Number.isFinite(sec) || sec <= 0) return ''
  const totalMin = Math.round(sec / 60)
  if (totalMin < 1) return `${Math.max(1, Math.round(sec))} 秒`
  if (totalMin < 60) return `${totalMin} 分钟`
  const h = Math.floor(totalMin / 60)
  const m = totalMin % 60
  return m ? `${h} 小时 ${m} 分` : `${h} 小时`
}

export interface M3u8Variant {
  url: string
  bandwidth?: number
  width?: number
  height?: number
}

export interface M3u8Segment {
  url: string
  duration: number
}

export interface ParsedM3u8 {
  isMaster: boolean
  variants: M3u8Variant[]
  segments: M3u8Segment[]
  durationSec: number
  encrypted: boolean
}

function resolveRelative(target: string, baseUrl: string): string {
  try {
    return new URL(target, baseUrl).toString()
  } catch {
    return target
  }
}

/** 解析 master 或 media m3u8 播放列表 */
export function parseM3u8Text(text: string, baseUrl: string): ParsedM3u8 {
  const lines = text.split(/\r?\n/).map((l) => l.trim())
  const variants: M3u8Variant[] = []
  const segments: M3u8Segment[] = []
  let durationSec = 0
  let encrypted = false
  let pendingStream: Omit<M3u8Variant, 'url'> | null = null
  let pendingDur: number | null = null

  for (const line of lines) {
    if (!line) continue
    if (line.startsWith('#EXT-X-KEY:')) {
      if (!/METHOD=NONE/i.test(line)) encrypted = true
      continue
    }
    if (line.startsWith('#EXT-X-STREAM-INF:')) {
      const bwMatch = line.match(/BANDWIDTH=(\d+)/i)
      const resMatch = line.match(/RESOLUTION=(\d+)x(\d+)/i)
      pendingStream = {
        bandwidth: bwMatch ? Number(bwMatch[1]) : undefined,
        width: resMatch ? Number(resMatch[1]) : undefined,
        height: resMatch ? Number(resMatch[2]) : undefined
      }
      continue
    }
    if (line.startsWith('#EXTINF:')) {
      const m = line.match(/^#EXTINF:\s*([0-9.]+)/i)
      pendingDur = m ? Number(m[1]) : 0
      continue
    }
    if (line.startsWith('#')) continue

    const abs = resolveRelative(line, baseUrl)
    if (pendingStream) {
      variants.push({ ...pendingStream, url: abs })
      pendingStream = null
    } else if (pendingDur !== null) {
      const dur = Number.isFinite(pendingDur) && pendingDur > 0 ? pendingDur : 0
      durationSec += dur
      segments.push({ url: abs, duration: dur })
      pendingDur = null
    }
  }

  // 按清晰度面积优先、其次码率从高到低排序
  variants.sort((a, b) => {
    const areaA = (a.width ?? 0) * (a.height ?? 0)
    const areaB = (b.width ?? 0) * (b.height ?? 0)
    if (areaA !== areaB) return areaB - areaA
    return (b.bandwidth ?? 0) - (a.bandwidth ?? 0)
  })

  return {
    isMaster: variants.length > 0,
    variants,
    segments,
    durationSec,
    encrypted
  }
}

/* ---------- 轻量 MPEG-TS / H.264 SPS 分辨率解析器（仅需前 64KB，零外部依赖） ---------- */

class BitReader {
  private bitPos = 0
  private readonly data: Uint8Array
  constructor(data: Uint8Array) {
    this.data = data
  }

  readBits(n: number): number {
    let val = 0
    for (let i = 0; i < n; i++) {
      if (this.bitPos >= this.data.length * 8) return val
      const byteIdx = this.bitPos >> 3
      const bitIdx = 7 - (this.bitPos & 7)
      val = (val << 1) | ((this.data[byteIdx] >> bitIdx) & 1)
      this.bitPos++
    }
    return val
  }

  readUE(): number {
    let zeros = 0
    while (this.bitPos < this.data.length * 8 && this.readBits(1) === 0) {
      zeros++
      if (zeros > 30) return 0
    }
    if (zeros === 0) return 0
    return ((1 << zeros) - 1) + this.readBits(zeros)
  }

  readSE(): number {
    const code = this.readUE()
    return code & 1 ? (code + 1) >> 1 : -(code >> 1)
  }
}

/** 去除 H.264 NAL 中的防竞争字节 0x03（00 00 03 -> 00 00） */
function removeEmulationBytes(nal: Uint8Array): Uint8Array {
  const out: number[] = []
  for (let i = 0; i < nal.length; i++) {
    if (i >= 2 && nal[i] === 0x03 && nal[i - 1] === 0x00 && nal[i - 2] === 0x00) {
      continue
    }
    out.push(nal[i])
  }
  return new Uint8Array(out)
}

/** 解析单个 H.264 SPS RBSP（不含 1 字节 NAL header）拿到真实像素宽高 */
export function parseH264Sps(rawRbsp: Uint8Array): { width: number; height: number } | null {
  try {
    const rbsp = removeEmulationBytes(rawRbsp)
    if (rbsp.length < 4) return null
    const br = new BitReader(rbsp)
    const profileIdc = br.readBits(8)
    br.readBits(8) // constraint flags
    br.readBits(8) // level_idc
    br.readUE() // seq_parameter_set_id

    let chromaFormatIdc = 1
    const highProfiles = new Set([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135])
    if (highProfiles.has(profileIdc)) {
      chromaFormatIdc = br.readUE()
      if (chromaFormatIdc === 3) br.readBits(1) // separate_colour_plane_flag
      br.readUE() // bit_depth_luma_minus8
      br.readUE() // bit_depth_chroma_minus8
      br.readBits(1) // qpprime_y_zero_transform_bypass_flag
      const seqScalingMatrixPresent = br.readBits(1)
      if (seqScalingMatrixPresent) {
        const count = chromaFormatIdc !== 3 ? 8 : 12
        for (let i = 0; i < count; i++) {
          if (br.readBits(1)) {
            const size = i < 6 ? 16 : 64
            let lastScale = 8
            let nextScale = 8
            for (let j = 0; j < size; j++) {
              if (nextScale !== 0) {
                const delta = br.readSE()
                nextScale = (lastScale + delta + 256) % 256
              }
              lastScale = nextScale === 0 ? lastScale : nextScale
            }
          }
        }
      }
    }

    br.readUE() // log2_max_frame_num_minus4
    const picOrderCntType = br.readUE()
    if (picOrderCntType === 0) {
      br.readUE() // log2_max_pic_order_cnt_lsb_minus4
    } else if (picOrderCntType === 1) {
      br.readBits(1)
      br.readSE()
      br.readSE()
      const n = Math.min(256, br.readUE())
      for (let i = 0; i < n; i++) br.readSE()
    }
    br.readUE() // max_num_ref_frames
    br.readBits(1) // gaps_in_frame_num_value_allowed_flag

    const picWidthInMbsMinus1 = br.readUE()
    const picHeightInMapUnitsMinus1 = br.readUE()
    const frameMbsOnlyFlag = br.readBits(1)
    if (!frameMbsOnlyFlag) br.readBits(1) // mb_adaptive_frame_field_flag
    br.readBits(1) // direct_8x8_inference_flag

    let cropLeft = 0
    let cropRight = 0
    let cropTop = 0
    let cropBottom = 0
    if (br.readBits(1)) {
      cropLeft = br.readUE()
      cropRight = br.readUE()
      cropTop = br.readUE()
      cropBottom = br.readUE()
    }

    const subWidthC = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1
    const subHeightC = chromaFormatIdc === 1 ? 2 : 1
    const cropUnitX = chromaFormatIdc === 0 ? 1 : subWidthC
    const cropUnitY = (chromaFormatIdc === 0 ? 1 : subHeightC) * (2 - frameMbsOnlyFlag)

    const width = (picWidthInMbsMinus1 + 1) * 16 - (cropLeft + cropRight) * cropUnitX
    const height = (2 - frameMbsOnlyFlag) * (picHeightInMapUnitsMinus1 + 1) * 16 - (cropTop + cropBottom) * cropUnitY

    if (width >= 160 && width <= 7680 && height >= 120 && height <= 4320) {
      return { width, height }
    }
    return null
  } catch {
    return null
  }
}

/** 解析单个 H.265 (HEVC) SPS RBSP（不含 2 字节 NAL header）拿到真实像素宽高 */
export function parseHevcSps(rawRbsp: Uint8Array): { width: number; height: number } | null {
  try {
    const rbsp = removeEmulationBytes(rawRbsp)
    if (rbsp.length < 12) return null
    const br = new BitReader(rbsp)
    br.readBits(4) // sps_video_parameter_set_id
    const maxSubLayersMinus1 = br.readBits(3)
    br.readBits(1) // sps_temporal_id_nesting_flag

    // profile_tier_level(1, maxSubLayersMinus1)
    br.readBits(2) // general_profile_space
    br.readBits(1) // general_tier_flag
    br.readBits(5) // general_profile_idc
    br.readBits(32) // general_profile_compatibility_flag
    br.readBits(1) // general_progressive_source_flag
    br.readBits(1) // general_interlaced_source_flag
    br.readBits(1) // general_non_packed_constraint_flag
    br.readBits(1) // general_frame_only_constraint_flag
    br.readBits(24) // general_reserved_zero_44bits (高24位)
    br.readBits(20) // general_reserved_zero_44bits (低20位)
    br.readBits(8) // general_level_idc

    const subLayerProfilePresent: number[] = []
    const subLayerLevelPresent: number[] = []
    for (let i = 0; i < maxSubLayersMinus1; i++) {
      subLayerProfilePresent.push(br.readBits(1))
      subLayerLevelPresent.push(br.readBits(1))
    }
    if (maxSubLayersMinus1 > 0) {
      for (let i = maxSubLayersMinus1; i < 8; i++) br.readBits(2)
    }
    for (let i = 0; i < maxSubLayersMinus1; i++) {
      if (subLayerProfilePresent[i]) {
        br.readBits(32)
        br.readBits(32)
        br.readBits(24)
      }
      if (subLayerLevelPresent[i]) br.readBits(8)
    }

    br.readUE() // sps_seq_parameter_set_id
    const chromaFormatIdc = br.readUE()
    if (chromaFormatIdc === 3) br.readBits(1) // separate_colour_plane_flag
    let width = br.readUE() // pic_width_in_luma_samples
    let height = br.readUE() // pic_height_in_luma_samples

    if (br.readBits(1)) {
      // conformance_window_flag
      const left = br.readUE()
      const right = br.readUE()
      const top = br.readUE()
      const bottom = br.readUE()
      const subWidthC = chromaFormatIdc === 1 || chromaFormatIdc === 2 ? 2 : 1
      const subHeightC = chromaFormatIdc === 1 ? 2 : 1
      width -= (left + right) * subWidthC
      height -= (top + bottom) * subHeightC
    }

    if (width >= 160 && width <= 7680 && height >= 120 && height <= 4320) {
      return { width, height }
    }
    return null
  } catch {
    return null
  }
}

/**
 * 扫描 MPEG-TS 同步包起点：兼容在 `.ts` 分片前伪装 PNG / GIF / JPEG 头部的国内采集站 CDN。
 * 连续命中 3 个间距 188 字节的 0x47 同步字节即认为找到真实 TS 起始偏移。
 */
function findTsSyncOffset(buf: Uint8Array): number {
  const maxScan = Math.min(4096, buf.length - 377)
  for (let i = 0; i <= maxScan; i++) {
    if (buf[i] === 0x47 && buf[i + 188] === 0x47 && buf[i + 376] === 0x47) {
      return i
    }
  }
  return -1
}

/**
 * 从原始视频字节流（支持带伪装文件头的 MPEG-TS 及裸 H.264 / H.265 Annex-B）提取精确分辨率。
 */
export function parseVideoResolutionFromBuffer(
  buf: Uint8Array
): { width: number; height: number; codec: 'H.264' | 'H.265' } | null {
  if (buf.length < 16) return null

  let stream = buf
  const tsStart = findTsSyncOffset(buf)
  if (tsStart >= 0) {
    const chunks: Uint8Array[] = []
    let videoPid = -1
    for (let offset = tsStart; offset + 188 <= buf.length; offset += 188) {
      if (buf[offset] !== 0x47) continue
      const pusi = (buf[offset + 1] & 0x40) !== 0
      const pid = ((buf[offset + 1] & 0x1f) << 8) | buf[offset + 2]
      if (pid === 0 || pid === 0x1fff) continue
      const afc = (buf[offset + 3] >> 4) & 0x03
      if (afc === 0 || afc === 2) continue
      let pos = offset + 4
      if (afc === 3) {
        const adaptLen = buf[pos]
        pos += 1 + adaptLen
      }
      if (pos >= offset + 188) continue
      if (
        pusi &&
        pos + 9 <= offset + 188 &&
        buf[pos] === 0x00 &&
        buf[pos + 1] === 0x00 &&
        buf[pos + 2] === 0x01
      ) {
        const streamId = buf[pos + 3]
        if (streamId >= 0xe0 && streamId <= 0xef) {
          videoPid = pid
          const pesHeaderDataLen = buf[pos + 8]
          pos += 9 + pesHeaderDataLen
        } else if (videoPid === pid) {
          continue
        }
      }
      if (videoPid !== -1 && pid === videoPid && pos < offset + 188) {
        chunks.push(buf.subarray(pos, offset + 188))
      }
    }
    if (chunks.length) {
      const totalLen = chunks.reduce((s, c) => s + c.length, 0)
      const merged = new Uint8Array(totalLen)
      let p = 0
      for (const c of chunks) {
        merged.set(c, p)
        p += c.length
      }
      stream = merged
    }
  }

  // 在 Annex-B 字节流中寻找 H.264 SPS (type 7) 或 H.265 SPS (type 33)
  for (let i = 0; i < stream.length - 8; i++) {
    let startLen = 0
    if (stream[i] === 0x00 && stream[i + 1] === 0x00) {
      if (stream[i + 2] === 0x01) startLen = 3
      else if (stream[i + 2] === 0x00 && stream[i + 3] === 0x01) startLen = 4
    }
    if (!startLen) continue
    const nalStart = i + startLen
    const h264Type = stream[nalStart] & 0x1f
    const hevcType = (stream[nalStart] >> 1) & 0x3f

    if (h264Type === 7 || hevcType === 33) {
      let nalEnd = Math.min(stream.length, nalStart + 256)
      for (let j = nalStart + 1; j < nalEnd - 3; j++) {
        if (
          stream[j] === 0x00 &&
          stream[j + 1] === 0x00 &&
          (stream[j + 2] === 0x01 || (stream[j + 2] === 0x00 && stream[j + 3] === 0x01))
        ) {
          nalEnd = j
          break
        }
      }
      if (h264Type === 7) {
        const res = parseH264Sps(stream.subarray(nalStart + 1, nalEnd))
        if (res) return { ...res, codec: 'H.264' }
      }
      if (hevcType === 33 && nalStart + 2 < nalEnd) {
        const res = parseHevcSps(stream.subarray(nalStart + 2, nalEnd))
        if (res) return { ...res, codec: 'H.265' }
      }
    }
    i = nalStart
  }
  return null
}

/** 向后兼容导出名 */
export function parseH264ResolutionFromBuffer(
  buf: Uint8Array
): { width: number; height: number } | null {
  const r = parseVideoResolutionFromBuffer(buf)
  return r ? { width: r.width, height: r.height } : null
}

/** 将常见 .srt 字幕文本转为浏览器原生支持的 WebVTT 格式 */
export function srtToVtt(text: string): string {
  const clean = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').trim()
  if (/^WEBVTT/i.test(clean)) return clean
  const converted = clean
    // 时间轴逗号改点号：00:01:02,500 --> 00:01:05,000
    .replace(/(\d{2}:\d{2}:\d{2}),(\d{3})/g, '$1.$2')
    // 去掉单独一行的纯数字序号（保留正文字幕）
    .replace(/(?:^|\n)\d+\n(?=\d{2}:\d{2}:\d{2}\.\d{3}\s*-->)/g, '\n')
  return `WEBVTT\n\n${converted.trim()}\n`
}
