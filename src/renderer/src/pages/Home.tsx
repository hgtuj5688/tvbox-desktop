import { useEffect } from 'react'
import { Link, NavLink, useNavigate } from 'react-router-dom'
import { Poster } from '@/components/Poster'
import { VodCard } from '@/components/VodCard'
import { useApp } from '@/store/useApp'
import { relativeTime, watchPercent } from '@/utils/format'
import { Icon } from '@/components/icons'
import type { CategoryBucket, HomeSection } from '@shared/types'

/** 从归并后的分类目录里，反查某个站点分类 id 对应的大类 / 子分类名 */
function resolveCategory(
  categories: CategoryBucket[],
  siteKey: string,
  typeId: string
): { bucket: string; sub: string } | null {
  for (const bucket of categories) {
    for (const sub of bucket.subs) {
      for (const site of sub.sites) {
        if (site.siteKey === siteKey && site.typeIds.includes(typeId)) {
          return { bucket: bucket.name, sub: sub.name }
        }
      }
    }
  }
  return null
}

export function Home(): JSX.Element {
  const history = useApp((s) => s.history)
  const home = useApp((s) => s.home)
  const homeLoading = useApp((s) => s.homeLoading)
  const homeLoaded = useApp((s) => s.homeLoaded)
  const loadHome = useApp((s) => s.loadHome)
  const navigate = useNavigate()
  const categories = useApp((s) => s.categories)
  const loadCategories = useApp((s) => s.loadCategories)
  const browseCategory = useApp((s) => s.browseCategory)

  // 「去分类浏览」：把内容位对应的站点分类，反查成分类目录的大类/子分类。
  // 先跳转（点击立即有反馈），再在后台反查并触发 browseCategory，
  // 搜索页挂载后边加载边出结果；「最新更新」这种没有单一分类的，直接进分类目录首页。
  const goBrowse = async (
    e: { preventDefault: () => void },
    section: HomeSection
  ): Promise<void> => {
    e.preventDefault()
    const typeId = section.key.includes('::') ? section.key.split('::')[1] : undefined
    if (!section.siteKey || !typeId || typeId === 'latest') {
      navigate('/search')
      return
    }
    navigate('/search')
    let cats = categories
    if (!cats.length) {
      await loadCategories()
      cats = useApp.getState().categories
    }
    const hit = resolveCategory(cats, section.siteKey, typeId)
    if (hit) void browseCategory(hit.bucket, hit.sub)
  }

  // 内容位要等站点列表就绪，所以不放进 init() 跟首屏一起等：
  // 先把「继续观看」画出来，内容位在后台拉，回来了再补上。
  useEffect(() => {
    if (!homeLoaded && !homeLoading) void loadHome()
  }, [homeLoaded, homeLoading, loadHome])

  // 精选：优先取第一个有内容的内容位第一条，退而求其次用最近观看的记录
  const featuredVod = home.find((s) => s.items?.length)?.items[0]
  const featuredHist = !featuredVod && history.length ? history[0] : null

  const featuredDetailTo = featuredVod
    ? `/detail/${encodeURIComponent(featuredVod.siteKey)}/${encodeURIComponent(featuredVod.vod_id)}`
    : ''

  const featuredPlayTo = featuredHist
    ? `/play/${encodeURIComponent(featuredHist.items[0].siteKey)}/${encodeURIComponent(
        featuredHist.items[0].vodId
      )}/${featuredHist.items[0].lineIndex}/${featuredHist.items[0].epIndex}`
    : ''

  return (
    <div className="page">
      <div className="hero">
        {featuredVod || featuredHist ? (
          <div className="hero-feature">
            <div className="hero-feature-main">
              <div className="hero-eyebrow">今日推荐</div>
              <h1 className="hero-feature-title">{featuredVod?.vod_name ?? featuredHist!.name}</h1>
              <div className="hero-feature-meta">
                {featuredVod ? (
                  <>
                    {featuredVod.vod_year ? <span>{featuredVod.vod_year}</span> : null}
                    {featuredVod.type_name ? (
                      <span className="tag tag-outline">{featuredVod.type_name}</span>
                    ) : null}
                    {featuredVod.vod_remarks ? <span>{featuredVod.vod_remarks}</span> : null}
                  </>
                ) : (
                  <span>上次看到 {relativeTime(featuredHist!.items[0].updatedAt)}</span>
                )}
              </div>
              <div className="hero-actions">
                {featuredVod ? (
                  <>
                    <Link className="btn btn-primary" to={featuredDetailTo}>
                      <Icon name="play" size={15} /> 立即播放
                    </Link>
                    <Link className="btn" to={featuredDetailTo}>
                      查看详情
                    </Link>
                  </>
                ) : (
                  <Link className="btn btn-primary" to={featuredPlayTo}>
                    <Icon name="play" size={15} /> 继续播放
                  </Link>
                )}
                <button
                  type="button"
                  className="btn btn-ghost"
                  disabled={homeLoading}
                  onClick={() => void loadHome(true)}
                >
                  {homeLoading ? <span className="spin" /> : <Icon name="refresh" size={15} />} 刷新推荐
                </button>
              </div>
            </div>
            <Poster
              src={featuredVod?.vod_pic ?? featuredHist!.pic}
              name={featuredVod?.vod_name ?? featuredHist!.name}
              className="hero-feature-poster"
            />
          </div>
        ) : (
          <div className="hero-welcome">
            <h1 className="hero-title">TVBox Desktop</h1>
            <p className="hero-sub">添加配置源后，这里会展示推荐影片与你的观看进度。</p>
            <div className="hero-actions">
              <NavLink to="/settings" className="btn btn-primary">
                管理配置源
              </NavLink>
              <NavLink to="/sites" className="btn">
                管理影视源
              </NavLink>
              <button
                type="button"
                className="btn btn-ghost"
                disabled={homeLoading}
                onClick={() => void loadHome(true)}
              >
                {homeLoading ? <span className="spin" /> : <Icon name="refresh" size={15} />} 刷新推荐
              </button>
            </div>
          </div>
        )}
      </div>

      {history.length ? (
        <div className="section">
          <div className="section-head">
            <div className="section-title">继续观看</div>
            <div className="section-more">
              <NavLink to="/history">全部记录 →</NavLink>
            </div>
          </div>
          <div className="continue-row">
            {history.slice(0, 6).map((group) => {
              const item = group.items[0]
              const pct = watchPercent(item)
              const to = `/play/${encodeURIComponent(item.siteKey)}/${encodeURIComponent(item.vodId)}/${item.lineIndex}/${item.epIndex}`
              return (
                <Link className="continue-card" key={group.key} to={to}>
                  <div className="continue-poster">
                    <Poster src={item.pic ?? group.pic} name={group.name} />
                    <span className="continue-play">
                      <Icon name="play" size={16} />
                    </span>
                  </div>
                  <div className="continue-body">
                    <div className="continue-title truncate" title={group.name}>
                      {group.name}
                    </div>
                    <div className="continue-sub truncate">
                      {item.epName || `第 ${item.epIndex + 1} 集`} · {relativeTime(item.updatedAt)}
                      {group.items.length > 1 ? ` · ${group.items.length} 个源` : ''}
                    </div>
                    {pct !== null ? (
                      <div className="continue-bar" title={`已看 ${pct}%`}>
                        <span style={{ width: `${pct}%` }} />
                      </div>
                    ) : null}
                  </div>
                </Link>
              )
            })}
          </div>
        </div>
      ) : null}

      {home.length
        ? home.map((section) => (
            <div className="section" key={section.key}>
              <div className="section-head">
                <div className="section-title">
                  {section.title}
                  {section.origin === 'default' ? (
                    <span className="tag tag-outline" style={{ marginLeft: 8 }}>
                      自动
                    </span>
                  ) : null}
                </div>
                <div className="section-more">
                  {section.error ? (
                    <span className="text-3" title={section.error}>
                      {section.error}
                    </span>
                  ) : (
                    <>
                      <span className="text-3">{section.items.length} 条</span>
                      <NavLink
                        to="/search"
                        style={{ marginLeft: 8 }}
                        onClick={(e) => void goBrowse(e, section)}
                      >
                        去分类浏览 →
                      </NavLink>
                    </>
                  )}
                </div>
              </div>
              {section.items.length ? (
                <div className="home-row">
                  {section.items.map((vod) => (
                    <VodCard key={`${vod.siteKey}-${vod.vod_id}`} vod={vod} />
                  ))}
                </div>
              ) : null}
            </div>
          ))
        : null}

      {homeLoading && !home.length ? (
        <div className="section">
          <div className="section-head">
            <div className="section-title">正在读取各站点的最近更新…</div>
            <div className="section-more">
              <span className="text-3">第一次会慢一点</span>
            </div>
          </div>
          <div className="home-row">
            {Array.from({ length: 6 }, (_, i) => (
              <div className="vod-card" key={i}>
                <span className="skeleton sk-poster" />
                <div className="vod-card-body">
                  <span className="skeleton sk-line" />
                  <span className="skeleton sk-line-short" />
                </div>
              </div>
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}
