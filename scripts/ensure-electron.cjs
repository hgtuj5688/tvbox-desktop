/**
 * 确保 Electron 二进制已下载。
 *
 * 背景：npm 默认从 GitHub Releases 拉取 Electron 二进制，国内网络极易中断
 * （表现为 `Error: Electron uninstall` 或 `TypeError: terminated`）。
 * 这里统一走国内镜像，并且只在缺少二进制时才触发下载。
 *
 * 网络抖动是这类下载失败的头号原因，所以做了两件事：
 *   1. 依次尝试多个镜像，一个不通就自动换下一个；
 *   2. 每个镜像最多重试 3 次；
 *   3. 失败时把真实的错误打出来，而不是只给一句笼统的提示。
 *
 * 想只用某个镜像：设置环境变量 ELECTRON_MIRROR 后再执行 npm install，
 * 此时只走这一个镜像（仍会重试），不会再尝试内置的备选。
 */
const fs = require('node:fs')
const path = require('node:path')
const { execFileSync } = require('node:child_process')

const root = path.join(__dirname, '..')
const electronDir = path.join(root, 'node_modules', 'electron')
const marker = path.join(electronDir, 'path.txt')
const installer = path.join(electronDir, 'install.js')

if (!fs.existsSync(electronDir)) {
  // 还没装 electron（比如只装了运行依赖），什么都不用做
  process.exit(0)
}

if (fs.existsSync(marker)) {
  process.exit(0)
}

// 用户显式指定的镜像排在最前，后面跟着内置的国内镜像兜底。
// 均为「镜像根」，install.js 会自行拼上 版本号/文件名。
const builtinMirrors = [
  'https://npmmirror.com/mirrors/electron/',
  'https://registry.npmmirror.com/-/binary/electron/'
]
const mirrors = process.env.ELECTRON_MIRROR
  ? [process.env.ELECTRON_MIRROR.replace(/\/+$/, '') + '/']
  : builtinMirrors
const RETRIES = 3

/** 打印一段错误详情，最多几行，避免刷屏 */
function showError(err, label) {
  const detail = (err && err.message ? err.message : String(err)).split('\n').slice(0, 6).join('\n')
  console.error(`[ensure-electron] ${label}：\n${detail}`)
}

function tryDownload(mirror, attempt) {
  console.log(`[ensure-electron] 正在通过 ${mirror} 下载（第 ${attempt}/${RETRIES} 次）…`)
  try {
    execFileSync(process.execPath, [installer], {
      stdio: 'inherit',
      env: { ...process.env, ELECTRON_MIRROR: mirror }
    })
    // install.js 成功会写出 path.txt 并解压 dist，确认一下再收工
    if (fs.existsSync(marker)) {
      console.log('[ensure-electron] 完成')
      return true
    }
    console.error('[ensure-electron] install.js 退出了，但没找到 path.txt，视为失败。')
  } catch (err) {
    showError(err, `镜像 ${mirror} 下载失败`)
  }
  return false
}

for (const mirror of mirrors) {
  for (let attempt = 1; attempt <= RETRIES; attempt++) {
    if (tryDownload(mirror, attempt)) process.exit(0)
  }
}

console.error(
  '\n[ensure-electron] 所有镜像都失败了。可以手动指定一个可用镜像后重试：\n' +
    '  PowerShell:  $env:ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/"; npm install\n' +
    '  Git Bash:    ELECTRON_MIRROR="https://npmmirror.com/mirrors/electron/" npm install\n' +
    '也可以直接去 https://github.com/electron/electron/releases 下载对应版本的\n' +
    'electron-v<版本>-win32-x64.zip，解压到 node_modules/electron/dist 后新建 path.txt（内容写 electron.exe）。'
)
process.exit(1)
