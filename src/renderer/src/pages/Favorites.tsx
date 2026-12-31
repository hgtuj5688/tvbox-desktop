import { useEffect } from 'react'
import { Link } from 'react-router-dom'
import type { FavoriteItem } from '@shared/types'
import { EmptyState } from '@/components/EmptyState'
import { Poster } from '@/components/Poster'
import { Icon } from '@/components/icons'
import { libraryKey, useApp } from '@/store/useApp'

export function Favorites(): JSX.Element {
  const favorites = useApp((s) => s.favorites)
  const loadLibrary = useApp((s) => s.loadLibrary)
  const clearFavorites = useApp((s) => s.clearFavorites)
  const removeFavorite = useApp((s) => s.removeFavorite)

  useEffect(() => {
    void loadLibrary()
  }, [loadLibrary])

  return (
    <div className="page">
      <div className="page-head">
        <div>
          <div className="page-title">收藏</div>
          <div className="page-sub">收藏 {favorites.length} 部</div>
        </div>
        <div className="page-actions">
          {favorites.length ? (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={() => {
                if (window.confirm('清空全部收藏？')) void clearFavorites()
              }}
            >
              <Icon name="trash" size={13} />
              清空收藏
            </button>
          ) : null}
        </div>
      </div>

      {favorites.length ? (
        <div className="poster-grid">
          {favorites.map((item: FavoriteItem) => (
            <div className="vod-card" key={libraryKey(item.siteKey, item.vodId)}>
              <Link to={`/detail/${encodeURIComponent(item.siteKey)}/${encodeURIComponent(item.vodId)}`}>
                <Poster src={item.pic} name={item.name} />
              </Link>
              <div className="vod-card-body">
                <Link
                  className="vod-card-title truncate"
                  to={`/detail/${encodeURIComponent(item.siteKey)}/${encodeURIComponent(item.vodId)}`}
                  title={item.name}
                >
                  {item.name}
                </Link>
                <div className="vod-card-meta">
                  {item.remarks ? <span className="truncate">{item.remarks}</span> : null}
                  {item.score ? <span className="vod-card-score">{item.score}</span> : null}
                </div>
                <div className="vod-card-tags">
                  <span className="tag tag-outline truncate">{item.siteName}</span>
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    title="取消收藏"
                    onClick={() => void removeFavorite(libraryKey(item.siteKey, item.vodId))}
                  >
                    <Icon name="trash" size={13} />
                  </button>
                </div>
              </div>
            </div>
          ))}
        </div>
      ) : (
        <EmptyState
          icon={<Icon name="star" size={26} />}
          title="还没有收藏"
          desc="在详情页点「收藏」，影片就会出现在这里，方便下次直接找到。"
        />
      )}
    </div>
  )
}
