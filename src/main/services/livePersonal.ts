import type { LiveFavorite, LivePersonal, LiveRecent } from '@shared/types'
import { readStore, writeStore } from './store'

/**
 * 直播频道的个性化数据：收藏 + 最近观看。
 *
 * 频道已跨源按 `name` 合并成一张卡（见 live.ts 的 mergeChannels），
 * 所以这里直接用 name 当主键，不记 url —— 换订阅、线路变了，收藏和最近照样对得上。
 */

const FAVORITES = 'live-favorites'
const RECENT = 'live-recent'
const MAX_RECENT = 20

async function readFavorites(): Promise<LiveFavorite[]> {
  const list = await readStore<LiveFavorite[]>(FAVORITES, [])
  return Array.isArray(list) ? list : []
}

async function readRecent(): Promise<LiveRecent[]> {
  const list = await readStore<LiveRecent[]>(RECENT, [])
  return Array.isArray(list) ? list : []
}

export async function listFavorites(): Promise<LiveFavorite[]> {
  return [...(await readFavorites())].sort((a, b) => b.addedAt - a.addedAt)
}

export async function listRecent(): Promise<LiveRecent[]> {
  return [...(await readRecent())].sort((a, b) => b.at - a.at)
}

/** 收藏 / 取消收藏，返回操作后的全量收藏列表（界面直接替换） */
export async function toggleFavorite(
  input: Omit<LiveFavorite, 'addedAt'>
): Promise<LiveFavorite[]> {
  const list = await readFavorites()
  const idx = list.findIndex((f) => f.name === input.name)
  if (idx >= 0) list.splice(idx, 1)
  else list.push({ ...input, addedAt: Date.now() })
  writeStore(FAVORITES, list)
  return [...list].sort((a, b) => b.addedAt - a.addedAt)
}

/** 记一次「点开某频道」：同名去重（只更新时间），最新在前，最多 MAX_RECENT 条 */
export async function recordRecent(input: Omit<LiveRecent, 'at'>): Promise<LiveRecent[]> {
  const list = await readRecent()
  const idx = list.findIndex((r) => r.name === input.name)
  if (idx >= 0) list.splice(idx, 1)
  list.unshift({ ...input, at: Date.now() })
  const trimmed = list.slice(0, MAX_RECENT)
  writeStore(RECENT, trimmed)
  return trimmed
}

export async function getPersonal(): Promise<LivePersonal> {
  const [favorites, recent] = await Promise.all([listFavorites(), listRecent()])
  return { favorites, recent }
}
