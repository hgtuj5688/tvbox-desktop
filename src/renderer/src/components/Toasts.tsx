import { useApp } from '@/store/useApp'

const ICON: Record<string, string> = {
  info: 'ℹ',
  success: '✓',
  warn: '!',
  danger: '×'
}

export function Toasts(): JSX.Element {
  const toasts = useApp((s) => s.toasts)
  const dismiss = useApp((s) => s.dismiss)

  return (
    <div className="toast-wrap" aria-live="polite" aria-label="通知">
      {toasts.map((t) => (
        <button
          key={t.id}
          type="button"
          className={`toast toast-${t.kind}`}
          style={{ textAlign: 'left' }}
          aria-label={`${t.text}，点击关闭`}
          onClick={() => dismiss(t.id)}
        >
          <span className="toast-icon" aria-hidden="true">
            {ICON[t.kind]}
          </span>
          <span
            className="toast-text"
            role={t.kind === 'danger' ? 'alert' : undefined}
            aria-live={t.kind === 'danger' ? 'assertive' : undefined}
          >
            {t.text}
          </span>
        </button>
      ))}
    </div>
  )
}
