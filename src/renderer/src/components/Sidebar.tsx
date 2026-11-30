import { NavLink, useLocation, useNavigate } from 'react-router-dom'
import { useApp } from '@/store/useApp'
import { Icon, type IconName } from './icons'

interface NavDef {
  to: string
  label: string
  icon: IconName
  count?: number
}

export function Sidebar(): JSX.Element {
  const collapsed = useApp((s) => s.settings?.sidebarCollapsed ?? false)
  const sites = useApp((s) => s.sites)
  const sources = useApp((s) => s.sources)
  const activePlay = useApp((s) => s.activePlay)
  const clearActivePlay = useApp((s) => s.clearActivePlay)
  const updateSettings = useApp((s) => s.updateSettings)
  const location = useLocation()
  const navigate = useNavigate()

  const enabledSites = sites.filter((s) => s.enabled && !s.unsupported).length
  const onPlayPage = location.pathname.startsWith('/play/')

  const nav: NavDef[] = [
    { to: '/', label: '首页', icon: 'home' },
    { to: '/search', label: '分类浏览', icon: 'grid' },
    { to: '/live', label: '电视直播', icon: 'live' },
    { to: '/library', label: '收藏与历史', icon: 'star' },
    { to: '/sites', label: '影视源', icon: 'layers', count: enabledSites },
    { to: '/settings', label: '设置', icon: 'settings', count: sources.length || undefined }
  ]

  function closeNowPlaying(): void {
    clearActivePlay()
    if (onPlayPage) navigate(-1)
  }

  return (
    <aside className={`sidebar${collapsed ? ' collapsed' : ''}`}>
      <div className="sidebar-brand">
        <div className="sidebar-logo">T</div>
        <div className="sidebar-name">TVBox Desktop</div>
      </div>

      <nav className="sidebar-nav">
        {nav.map((item) => (
          <NavLink
            key={item.to}
            to={item.to}
            end={item.to === '/'}
            className={({ isActive }) => `nav-item${isActive ? ' active' : ''}`}
            title={item.label}
          >
            <span className="nav-icon">
              <Icon name={item.icon} />
            </span>
            <span className="nav-label">{item.label}</span>
            {item.count ? <span className="nav-count">{item.count}</span> : null}
          </NavLink>
        ))}
      </nav>

      {activePlay ? (
        <div className="sidebar-playing-wrap">
          {/* 关闭按钮不能嵌在 NavLink(<a>) 里，改为同级绝对定位，视觉位置不变 */}
          <div style={{ position: 'relative' }}>
            <NavLink
              to={activePlay.path}
              className={`sidebar-playing${onPlayPage ? ' active' : ''}`}
              style={!collapsed ? { paddingRight: 38 } : undefined}
              title={`回到正在播放：${activePlay.title ?? '视频'}${activePlay.epName ? ` · ${activePlay.epName}` : ''}`}
            >
              <span className="sidebar-playing-icon">
                <Icon name="play" size={13} />
              </span>
              {!collapsed ? (
                <div className="sidebar-playing-body">
                  <div className="sidebar-playing-label">正在播放</div>
                  <div className="sidebar-playing-title truncate">
                    {activePlay.title ?? '返回播放器'}
                  </div>
                  {activePlay.epName ? (
                    <div className="sidebar-playing-sub truncate">{activePlay.epName}</div>
                  ) : null}
                </div>
              ) : null}
            </NavLink>
            {!collapsed ? (
              <button
                type="button"
                className="sidebar-playing-close"
                style={{ position: 'absolute', right: 11, top: '50%', transform: 'translateY(-50%)' }}
                title="关闭并释放后台播放器"
                aria-label="关闭正在播放"
                onClick={closeNowPlaying}
              >
                ×
              </button>
            ) : null}
          </div>
        </div>
      ) : null}

      <div className="sidebar-foot">
        <button
          type="button"
          className="nav-item"
          title={collapsed ? '展开侧栏' : '收起侧栏'}
          onClick={() => void updateSettings({ sidebarCollapsed: !collapsed })}
        >
          <span className="nav-icon">
            <Icon name={collapsed ? 'chevron-right' : 'chevron-left'} />
          </span>
          <span className="nav-label">收起侧栏</span>
        </button>
      </div>
    </aside>
  )
}
