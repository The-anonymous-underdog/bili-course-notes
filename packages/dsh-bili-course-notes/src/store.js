/**
 * 状态与日志的落盘（单一 state.json，原子写）。
 *
 * 字段：
 *   seen      { [标题]: 时间戳 }   已处理过的视频（静默去重表）
 *   pending   { title, count } | null  稳定性去抖（防标签切换抖动）
 *   videos    [{ title, subject, bvid, at, docx, md }]  已总结的视频
 *   lastObserved { title, proc, at }   最近一次观察到的前台窗口
 *   lastDocx  string                最近一次生成的 Word 路径
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

export function statePath(config) {
  return join(config.outputDir, '.state', 'state.json')
}

function normalize(raw) {
  const state = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  if (!state.seen || typeof state.seen !== 'object' || Array.isArray(state.seen)) state.seen = {}
  if (!Array.isArray(state.videos)) state.videos = []
  if (state.pending === undefined) state.pending = null
  if (!state.lastObserved || typeof state.lastObserved !== 'object') state.lastObserved = { title: '', proc: '', at: 0 }
  if (typeof state.lastDocx !== 'string') state.lastDocx = ''
  return state
}

export function loadState(config) {
  try {
    return normalize(JSON.parse(readFileSync(statePath(config), 'utf8')))
  } catch {
    return normalize({})
  }
}

export function atomicWrite(file, text) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = file + '.tmp.' + process.pid
  writeFileSync(tmp, text, 'utf8')
  renameSync(tmp, file)
}

export function saveState(config, state) {
  atomicWrite(statePath(config), JSON.stringify(state, null, 2) + '\n')
}

export function markSeen(state, title, at) {
  state.seen[String(title)] = at ?? Date.now()
  const keys = Object.keys(state.seen)
  if (keys.length > 800) {
    keys.sort((a, b) => (state.seen[a] ?? 0) - (state.seen[b] ?? 0))
    for (const key of keys.slice(0, keys.length - 800)) delete state.seen[key]
  }
}

export function ensureDir(dir) {
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true })
  return dir
}
