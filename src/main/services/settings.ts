import type { AppSettings } from '@shared/types'
import { DEFAULT_UA } from './http'
import { readStore, writeStore } from './store'

const NAME = 'settings'
/** 一次性迁移标记单独存放，避免污染用户可见的 settings 对象 */
const MIGRATION_NAME = 'settings-migration'

export const DEFAULT_SETTINGS: AppSettings = {
  concurrency: 8,
  timeout: 20,
  userAgent: DEFAULT_UA,
  accent: '#2563EB',
  density: 'compact',
  sidebarCollapsed: false,
  // 采集站里「XX解说 / 一口气看完」这类二创短片和正片同名同封面，默认挡掉
  filterCommentary: true,
  // 看完一集自动播下一集，倒计时 3 秒（播放页可临时取消）
  autoPlayNext: true,
  autoPlayNextDelay: 3,
  externalPlayer: { command: '', args: ['{url}'], prefer: ['PotPlayer', 'mpv', 'VLC'] },
  window: { width: 1440, height: 900 },
  // API Key 默认留空：没填之前「AI 总结本集」按钮会提示去设置页填
  ai: { apiKey: '', model: 'deepseek-flash', baseUrl: '' }
}

export async function getSettings(): Promise<AppSettings> {
  const stored = await readStore<Partial<AppSettings>>(NAME, {})
  const migrated = await readStore<Record<string, boolean>>(MIGRATION_NAME, {})

  // 历史默认值是 5 秒，现改为 3 秒。只迁移一次：命中的是「仍是旧默认值」的用户，
  // 迁移后打标记；之后用户手动改回任意秒数（包括 5）都不会再被覆盖。
  let effective = stored
  if (!migrated.autoNextDelay3 && stored.autoPlayNextDelay === 5) {
    effective = { ...stored, autoPlayNextDelay: 3 }
    writeStore(NAME, effective)
    writeStore(MIGRATION_NAME, { ...migrated, autoNextDelay3: true })
  }

  return {
    ...DEFAULT_SETTINGS,
    ...effective,
    externalPlayer: { ...DEFAULT_SETTINGS.externalPlayer, ...(effective.externalPlayer ?? {}) },
    window: { ...DEFAULT_SETTINGS.window, ...(effective.window ?? {}) },
    ai: { ...DEFAULT_SETTINGS.ai, ...(effective.ai ?? {}) }
  }
}

export async function saveSettings(patch: Partial<AppSettings>): Promise<AppSettings> {
  const next = { ...(await getSettings()), ...patch }
  writeStore(NAME, next)
  return next
}
