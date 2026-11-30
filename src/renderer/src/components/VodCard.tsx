import { memo } from 'react'
import { Link } from 'react-router-dom'
import type { Vod } from '@shared/types'
import { normalizeArea, normalizeYear, parseScore } from '@shared/filterMeta'
import { Poster } from '@/components/Poster'

type VodCardData = Vod & { alternatives?: Vod[]; allSiteKeys?: string[] }

/**
 * 只比对真正影响卡片渲染的字段。
 *
 * 聚合搜索每收到一个站点进度都会重跑 mergeResults，合并后的每条影片都是
 * 新对象（展开复制 + 新 alternatives 数组），默认浅比较会让整面海报墙全部
 * 重渲染。这里逐字段比对展示内容与跳转目标所需的数据，内容没变就跳过渲染。
 */
function sameRenderData(a: VodCardData, b: VodCardData): boolean {
  if (a === b) return true
  if (
    a.siteKey !== b.siteKey ||
    a.vod_id !== b.vod_id ||
    a.siteName !== b.siteName ||
    a.vod_name !== b.vod_name ||
    a.vod_pic !== b.vod_pic ||
    a.vod_remarks !== b.vod_remarks ||
    a.vod_score !== b.vod_score ||
    a.vod_year !== b.vod_year ||
    a.vod_area !== b.vod_area
  ) {
    return false
  }
  const ak = a.allSiteKeys ?? []
  const bk = b.allSiteKeys ?? []
  if (ak.length !== bk.length) return false
  for (let i = 0; i < ak.length; i++) {
    if (ak[i] !== bk[i]) return false
  }
  // alternatives 决定「N 个源」提示与按片源跳转的目标条目
  const aa = a.alternatives ?? []
  const ba = b.alternatives ?? []
  if (aa.length !== ba.length) return false
  for (let i = 0; i < aa.length; i++) {
    if (
      aa[i].siteKey !== ba[i].siteKey ||
      aa[i].vod_id !== ba[i].vod_id ||
      aa[i].siteName !== ba[i].siteName
    ) {
      return false
    }
  }
  return true
}

/**
 * 一张影片卡。搜索结果、分类浏览和首页内容位共用。
 *
 * 首页内容位给的是各站自己的原始列表（没有做跨站同名合并），所以这里
 * `alternatives` / `allSiteKeys` 都是可选的——没有就不显示「N 个源」那个标签。
 */
export const VodCard = memo(function VodCard({
  vod,
  preferredSiteKey
}: {
  vod: VodCardData
  /** 搜索后按某个具体片源过滤时，点卡优先跳到该片源对应的条目 */
  preferredSiteKey?: string | null
}): JSX.Element {
  const chosen =
    preferredSiteKey && preferredSiteKey !== vod.siteKey
      ? (vod.alternatives ?? []).find((a) => a.siteKey === preferredSiteKey) ?? vod
      : vod

  const target = {
    pathname: `/detail/${encodeURIComponent(chosen.siteKey)}/${encodeURIComponent(chosen.vod_id)}`
  }
  const altCount = vod.allSiteKeys?.length ?? 1
  const year = normalizeYear(vod.vod_year)
  const area = normalizeArea(vod.vod_area)
  const score = parseScore(vod.vod_score)
  const subInfo = [year, area].filter(Boolean).join(' · ')
  const allSiteNames = Array.from(
    new Set([vod.siteName, ...(vod.alternatives ?? []).map((a) => a.siteName)])
  )

  return (
    <Link className="vod-card" to={target}>
      <Poster src={vod.vod_pic} name={vod.vod_name} />
      <div className="vod-card-body">
        <div className="vod-card-title" title={vod.vod_name}>
          {vod.vod_name}
        </div>
        <div className="vod-card-meta">
          {vod.vod_remarks ? <span className="vod-card-remarks">{vod.vod_remarks}</span> : null}
          {score !== null ? <span className="vod-card-score">{score.toFixed(1)}</span> : null}
        </div>
        {subInfo ? <div className="vod-card-sub truncate">{subInfo}</div> : null}
      </div>
      <div className="vod-card-footer">
        <span className="tag tag-outline" title={allSiteNames.join('、')}>
          {chosen.siteName}
        </span>
        {altCount > 1 ? (
          <span className="tag tag-accent" title={`可切换片源：${allSiteNames.join('、')}`}>
            {altCount} 个源
          </span>
        ) : null}
      </div>
    </Link>
  )
},
(prev, next) =>
  prev.preferredSiteKey === next.preferredSiteKey && sameRenderData(prev.vod, next.vod))
