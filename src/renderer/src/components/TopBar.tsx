import { useEffect, useRef, useState } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'
import { useApp } from '@/store/useApp'
import { Icon } from './icons'

export function TopBar(): JSX.Element {
  const navigate = useNavigate()
  const location = useLocation()
  const info = useApp((s) => s.info)
  const settings = useApp((s) => s.settings)
  const updateSettings = useApp((s) => s.updateSettings)
  const syncAll = useApp((s) => s.syncAll)
  const syncing = useApp((s) => s.syncing)

  const [keyword, setKeyword] = useState('')
  const [historyOpen, setHistoryOpen] = useState(false)
  const [alwaysOnTop, setAlwaysOnTop] = useState(false)
  const inputRef = useRef<HTMLInputElement | null>(null)
  const boxRef = useRef<HTMLDivElement | null>(null)
  const busy = Object.keys(syncing).length > 0
  const searchHistory = settings?.searchHistory ?? []
  const isDark =
    settings?.theme === 'dark' ||
    (settings?.theme === 'system' &&
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-color-scheme: dark)').matches)

  useEffect(() => {
    void window.api.window
      .getAlwaysOnTop()
      .then((v) => setAlwaysOnTop(Boolean(v)))
      .catch(() => undefined)
  }, [])

  // 从搜索页返回时把关键词带回输入框
  useEffect(() => {
    if (location.pathname === '/search') {
      const wd = new URLSearchParams(location.search).get('wd') ?? ''
      setKeyword(wd)
    }
  }, [location])

  // 点搜索框外部关闭历史下拉
  useEffect(() => {
    const onDown = (e: MouseEvent): void => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) {
        setHistoryOpen(false)
      }
    }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [])

  // 常用快捷键：Ctrl+K 或非输入态下按「/」快速聚焦搜索框
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent): void => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault()
        inputRef.current?.focus()
        inputRef.current?.select()
        return
      }
      if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const tag = (e.target as HTMLElement | null)?.tagName
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return
        e.preventDefault()
        inputRef.current?.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  function submit(customWd?: string): void {
    const wd = (customWd ?? keyword).trim()
    if (!wd) return
    setHistoryOpen(false)
    navigate(`/search?wd=${encodeURIComponent(wd)}`)
  }

  function removeHistoryWord(word: string): void {
    void updateSettings({ searchHistory: searchHistory.filter((w) => w !== word) })
  }

  async function toggleTop(): Promise<void> {
    const next = await window.api.window.setAlwaysOnTop(!alwaysOnTop)
    setAlwaysOnTop(Boolean(next))
  }

  function toggleTheme(): void {
    void updateSettings({ theme: isDark ? 'light' : 'dark' })
  }

  return (
    <header className="topbar">
      <div className="search-box" ref={boxRef}>
        <span className="search-icon">
          <Icon name="search" size={15} />
        </span>
        <input
          ref={inputRef}
          value={keyword}
          placeholder="搜索影片、剧集、动漫…（回车搜索 · Ctrl+K 聚焦）"
          onFocus={() => setHistoryOpen(true)}
          onChange={(e) => setKeyword(e.target.value)}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') submit()
            if (e.key === 'Escape') {
              setHistoryOpen(false)
              if (keyword) setKeyword('')
              else inputRef.current?.blur()
            }
          }}
        />
        {keyword ? (
          <button
            type="button"
            className="search-clear"
            title="清空输入（Esc）"
            aria-label="清空输入"
            onClick={() => {
              setKeyword('')
              inputRef.current?.focus()
            }}
          >
            ×
          </button>
        ) : null}

        {historyOpen && searchHistory.length > 0 ? (
          <div className="search-pop">
            <div className="search-pop-head">
              <span>最近搜索</span>
              <button
                type="button"
                className="search-pop-clear"
                onClick={() => void updateSettings({ searchHistory: [] })}
              >
                清空
              </button>
            </div>
            <div className="search-pop-list">
              {searchHistory.map((item) => (
                <div className="search-pop-item" key={item}>
                  <button
                    type="button"
                    className="search-pop-word"
                    onClick={() => {
                      setKeyword(item)
                      submit(item)
                    }}
                  >
                    <Icon name="clock" size={12} />
                    <span className="truncate">{item}</span>
                  </button>
                  <button
                    type="button"
                    className="search-pop-del"
                    title="删除记录"
                    onClick={() => removeHistoryWord(item)}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          </div>
        ) : null}
      </div>

      <div className="topbar-spacer" />

      <button
        type="button"
        className={`btn btn-ghost btn-sm${alwaysOnTop ? ' is-pinned' : ''}`}
        onClick={() => void toggleTop()}
        title={alwaysOnTop ? '取消窗口置顶' : '将窗口置顶（边看剧边处理其它事）'}
      >
        <Icon name="pin" size={14} /> {alwaysOnTop ? '已置顶' : '置顶'}
      </button>

      <button
        type="button"
        className="btn btn-ghost btn-sm"
        onClick={toggleTheme}
        title={isDark ? '切换到纯白浅色外观' : '切换到护眼深色外观'}
      >
        <Icon name={isDark ? 'sun' : 'moon'} size={14} /> {isDark ? '浅色' : '深色'}
      </button>

      <button
        type="button"
        className="btn btn-ghost btn-sm"
        disabled={busy}
        onClick={() => void syncAll()}
        title="重新拉取所有已启用的配置源"
      >
        {busy ? <span className="spin" /> : <Icon name="refresh" size={14} />} 同步配置
      </button>

      <span className="tag tag-outline mono" title={`用户数据目录：${info?.userData ?? ''}`}>
        v{info?.version ?? '0.3.0'}
      </span>
    </header>
  )
}
