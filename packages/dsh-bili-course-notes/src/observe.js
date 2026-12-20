/**
 * 浏览器前台窗口观察（Windows）：读出「当前最前面那个窗口」的标题与进程名。
 *
 * 为什么落到文件：PowerShell 的 stdout 受控制台代码页影响，中文标题经常变
 * 成乱码。改成脚本用 UTF-8 写文件、Node 端读 UTF-8，标题就一定是原样。
 */

import { execFile } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileP = promisify(execFile)

/** 浏览器 / 视频客户端进程名（统一小写去 .exe 后比对）。 */
const BROWSER_PROCESSES = new Set([
  'chrome', 'msedge', 'edge', 'firefox', 'iexplore', 'opera', 'brave', 'chromium',
  'vivaldi', 'yandex', 'librewolf', 'waterfox', 'arc',
  '360chrome', '360se', '360browser', 'qqbrowser', 'sogouexplorer', 'maxthon', 'ucbrowser', 'quark',
  'bilibili', '哔哩哔哩', 'douyin', '抖音', 'aweme', 'kuaishou', '快手',
  'xigua', '西瓜视频', 'youku', '优酷', 'iqiyi', '爱奇艺', 'pps',
  'qqlive', 'tencentvideo', '腾讯视频', 'mgtv', '芒果tv', 'migu', '咪咕视频',
  'weishi', '微视', 'sohuvideo', '搜狐视频', 'letv', '乐视',
  'potplayer', 'vlc', 'mpv', 'kmplayer', 'mpc-hc', 'mpc-be',
])

/** 标题末尾要剥离的平台 / 浏览器后缀（循环剥离，处理「标题 - 哔哩哔哩 - Google Chrome」）。 */
const TITLE_SUFFIXES = [
  ' - Google Chrome', ' - Microsoft​ Edge', ' - Microsoft Edge', ' - Mozilla Firefox',
  ' - Chromium', ' - Opera', ' - Brave', ' - Internet Explorer', ' - Arc',
  ' - 谷歌浏览器', ' - 微软 Edge', ' - 火狐浏览器', ' - 360极速浏览器',
  '_哔哩哔哩_bilibili', '_哔哩哔哩', ' - 哔哩哔哩', ' - bilibili', '-bilibili', ' - Bilibili',
  ' - YouTube', ' - 优酷', ' - 爱奇艺', ' - 腾讯视频', ' - 芒果TV', ' - 抖音', ' - 快手',
]

/**
 * 前台窗口读取脚本：结果写到文件（UTF-8），避免控制台代码页把中文标题变乱码。
 * 以行为单位数组拼装，避免在源码里嵌套多行模板字符串。
 */
const PS_LINES = [
  'param([string]$OutFile)',
  'Add-Type -ErrorAction SilentlyContinue @"',
  'using System;',
  'using System.Runtime.InteropServices;',
  'using System.Text;',
  'public static class BiliFgWin {',
  '  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();',
  '  [DllImport("user32.dll", CharSet=CharSet.Unicode)] public static extern int GetWindowText(IntPtr h, StringBuilder s, int n);',
  '  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);',
  '}',
  '"@',
  '$h = [BiliFgWin]::GetForegroundWindow()',
  '$sb = New-Object System.Text.StringBuilder 1024',
  '[void][BiliFgWin]::GetWindowText($h, $sb, 1024)',
  '$procId = 0',
  '[void][BiliFgWin]::GetWindowThreadProcessId($h, [ref]$procId)',
  "$pname = ''",
  "try { $pname = (Get-Process -Id $procId -ErrorAction Stop).ProcessName } catch { $pname = '' }",
  "$text = 'TITLE=' + $sb.ToString() + [Environment]::NewLine + 'PROC=' + $pname",
  '[System.IO.File]::WriteAllText($OutFile, $text, (New-Object System.Text.UTF8Encoding($false)))',
]
const PS_SCRIPT = PS_LINES.join('\n') + '\n'

export function isBrowserProc(proc) {
  return BROWSER_PROCESSES.has(String(proc || '').toLowerCase().replace(/[.]exe$/i, '').trim())
}

/** 反复剥离平台/浏览器后缀，直到不再变化。 */
export function cleanTitle(raw) {
  let title = String(raw || '').trim()
  let changed = true
  while (changed) {
    changed = false
    for (const suffix of TITLE_SUFFIXES) {
      if (title.endsWith(suffix)) {
        title = title.slice(0, -suffix.length).trim()
        changed = true
      }
    }
  }
  return title
}

/**
 * 读一次前台窗口。
 * @returns {Promise<{title: string, proc: string} | null>} 读不到时返回 null。
 */
export async function readForeground(runtime) {
  const ps1 = join(runtime.stateDir, 'observe.ps1')
  const out = join(runtime.stateDir, 'observe.out')
  try {
    writeFileSync(ps1, PS_SCRIPT, 'utf8')
    await execFileP('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-File', ps1, '-OutFile', out,
    ], { timeout: 15000, windowsHide: true })
    const text = readFileSync(out, 'utf8').replace(/^\uFEFF/, '')
    return {
      title: (text.match(/^TITLE=([^\r\n]*)/m)?.[1] ?? '').replace(/\r$/, '').trim(),
      proc: (text.match(/^PROC=([^\r\n]*)/m)?.[1] ?? '').replace(/\r$/, '').trim(),
    }
  } catch {
    return null
  }
}

/**
 * 把一次观察结果判定成「是不是一个值得整理的 B 站课程视频」。
 * @returns {{ok: boolean, title: string, reason: string, bilibili: boolean}}
 */
export function parseForeground(fg, config) {
  const proc = String((fg && fg.proc) || '')
  const raw = String((fg && fg.title) || '').trim()
  if (!isBrowserProc(proc)) return { ok: false, title: '', reason: '前台不是浏览器/视频客户端（' + (proc || '未知') + '）', bilibili: false }
  if (!raw) return { ok: false, title: '', reason: '窗口无标题', bilibili: false }
  const bilibili = /哔哩哔哩|bilibili/i.test(raw)
  if (config.requireBilibili && !bilibili) return { ok: false, title: '', reason: '不是 B 站页面', bilibili: false }
  const cleaned = cleanTitle(raw)
  if (cleaned.length < config.titleMinLen) return { ok: false, title: '', reason: '标题过短', bilibili }
  // 首页 / 搜索页 / 排行榜 / 直播间：标题里仍带平台名或属于栏目名
  if (/哔哩哔哩|bilibili/i.test(cleaned)) return { ok: false, title: cleaned, reason: 'B 站列表页或首页（非具体视频）', bilibili }
  if (/^(搜索|首页|热门|排行榜|直播|消息|动态|我的|稍后再看|收藏夹|历史|投稿)/.test(cleaned)) {
    return { ok: false, title: cleaned, reason: 'B 站栏目页（非具体视频）', bilibili }
  }
  return { ok: true, title: cleaned, reason: '', bilibili }
}
