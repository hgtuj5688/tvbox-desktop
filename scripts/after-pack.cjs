/**
 * electron-builder afterPack 钩子：精简多余 Chromium 语言包。
 * Electron 默认携带 50+ 个 locales/*.pak（约 30MB），中文 Windows 桌面客户端
 * 仅需保留 zh-CN.pak 与 en-US.pak，既减小便携包/安装包体积又不影响任何运行功能。
 */
const fs = require('node:fs')
const path = require('node:path')

const KEEP = new Set(['zh-CN.pak', 'en-US.pak'])

module.exports = async function afterPack(context) {
  const localesDir = path.join(context.appOutDir, 'locales')
  if (!fs.existsSync(localesDir)) return
  let removed = 0
  let savedBytes = 0
  for (const name of fs.readdirSync(localesDir)) {
    if (KEEP.has(name)) continue
    const full = path.join(localesDir, name)
    try {
      const stat = fs.statSync(full)
      if (stat.isFile()) {
        fs.unlinkSync(full)
        removed++
        savedBytes += stat.size
      }
    } catch {
      // 忽略删除异常
    }
  }
  console.log(
    `[after-pack] 已清理 ${removed} 个非必要语言包，释放 ${(savedBytes / 1024 / 1024).toFixed(2)} MB`
  )
}
