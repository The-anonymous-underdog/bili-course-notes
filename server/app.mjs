#!/usr/bin/env node
/**
 * B站课程笔记 · 本地控制台（不依赖 DSH 启动）
 *
 * 作用：
 *   1. 静态托管 web/ 下的控制台页面；
 *   2. 直接读磁盘状态（课程笔记/.state/state.json、产出目录、日志），
 *      所以 DSH 没开也能看到「上次检测到什么、已经生成了哪些笔记」；
 *   3. DSH 在线时，通过它的插件 HTTP 接口做实时控制：开关、调轮询间隔、
 *      立即扫描；离线时这些操作会如实提示「引擎离线」。
 *   4. 自己也能读一次前台窗口（复用插件的 observe.js），用于「实时观察」
 *      面板 —— 不需要 DSH 进程。
 *
 * 零依赖，Node 内置模块即可。
 */

import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { existsSync, readFileSync, readdirSync, realpathSync, statSync } from 'node:fs'
import { extname, join, normalize, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)))
const WEB_DIR = join(ROOT, 'web')
const OUT_DIR = process.env.BILI_NOTES_DIR || join(ROOT, '课程笔记')
const STATE_DIR = join(OUT_DIR, '.state')
const PORT = Number(process.env.BILI_NOTES_PORT || 57421)
const DSH_BASE = process.env.DSH_BASE || 'http://127.0.0.1:57021'
const API_PREFIX = '/bili-notes/api'
const OPEN_BROWSER = !process.argv.includes('--no-open')

const observe = await import(new URL('../packages/dsh-bili-course-notes/src/observe.js', import.meta.url))
const OBSERVE_CONFIG = { requireBilibili: true, titleMinLen: 4 }

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.png': 'image/png',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.md': 'text/markdown; charset=utf-8',
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  res.end(text)
}

function readJsonBody(req) {
  return new Promise((resolvePromise) => {
    const chunks = []
    let size = 0
    req.on('data', (chunk) => {
      size += chunk.length
      if (size > 512 * 1024) {
        req.destroy()
        resolvePromise({})
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim()
      if (!text) return resolvePromise({})
      try {
        resolvePromise(JSON.parse(text))
      } catch {
        resolvePromise({})
      }
    })
    req.on('error', () => resolvePromise({}))
  })
}

function readState() {
  try {
    return JSON.parse(readFileSync(join(STATE_DIR, 'state.json'), 'utf8'))
  } catch {
    return { seen: {}, videos: [], lastObserved: { title: '', proc: '', at: 0 }, lastDocx: '' }
  }
}

function readLogTail(lines) {
  try {
    const text = readFileSync(join(STATE_DIR, 'app.log'), 'utf8')
    return text.trim().split('\n').slice(-(lines || 80))
  } catch {
    return []
  }
}

function readSettings() {
  try {
    return JSON.parse(readFileSync(join(STATE_DIR, 'settings.json'), 'utf8'))
  } catch {
    return null
  }
}

/** 列出产出目录里的 docx（知识总结 / 学科手册 / 总览 / 索引）。 */
function listDocs() {
  const docs = { summaries: [], manuals: [], overviews: [] }
  const summaryRoot = join(OUT_DIR, '知识总结')
  try {
    for (const subject of readdirSync(summaryRoot, { withFileTypes: true })) {
      if (!subject.isDirectory()) continue
      const dir = join(summaryRoot, subject.name)
      for (const file of readdirSync(dir)) {
        if (!file.toLowerCase().endsWith('.docx')) continue
        const full = join(dir, file)
        const st = statSync(full)
        docs.summaries.push({ subject: subject.name, name: file, path: full, bytes: st.size, at: st.mtimeMs })
      }
    }
    for (const file of readdirSync(summaryRoot)) {
      if (file.toLowerCase().endsWith('.docx')) {
        const full = join(summaryRoot, file)
        const st = statSync(full)
        docs.overviews.push({ name: file, path: full, bytes: st.size, at: st.mtimeMs })
      }
    }
  } catch { /* 还没有产出 */ }
  const mapRoot = join(OUT_DIR, '知识地图')
  try {
    for (const subject of readdirSync(mapRoot, { withFileTypes: true })) {
      if (!subject.isDirectory() || subject.name === '.state') continue
      const full = join(mapRoot, subject.name, '学习手册.docx')
      if (!existsSync(full)) continue
      const st = statSync(full)
      docs.manuals.push({ subject: subject.name, name: '学习手册.docx', path: full, bytes: st.size, at: st.mtimeMs })
    }
    const overview = join(mapRoot, '课程总览.docx')
    if (existsSync(overview)) {
      const st = statSync(overview)
      docs.overviews.push({ name: '课程总览.docx', path: overview, bytes: st.size, at: st.mtimeMs })
    }
  } catch { /* 还没有产出 */ }
  docs.summaries.sort((a, b) => b.at - a.at)
  return docs
}

async function engineStatus() {
  try {
    const res = await fetch(DSH_BASE + API_PREFIX + '/status', { signal: AbortSignal.timeout(1600) })
    if (!res.ok) return { online: false, reason: 'HTTP ' + res.status }
    const body = await res.json()
    return { online: true, base: DSH_BASE, snapshot: body }
  } catch (error) {
    return { online: false, reason: error && error.message ? error.message : '连接失败' }
  }
}

let foregroundCache = { at: 0, value: null }
async function currentForeground() {
  const now = Date.now()
  if (foregroundCache.value && now - foregroundCache.at < 1500) return foregroundCache.value
  const fg = await observe.readForeground({ stateDir: STATE_DIR })
  let value = null
  if (fg) {
    const parsed = observe.parseForeground(fg, OBSERVE_CONFIG)
    value = {
      title: fg.title,
      proc: fg.proc,
      ok: parsed.ok,
      matched: parsed.title,
      reason: parsed.reason,
      at: now,
    }
  }
  foregroundCache = { at: now, value }
  return value
}

function safeFile(path) {
  if (!path) return null
  try {
    const target = realpathSync(resolve(normalize(path)))
    const root = realpathSync(OUT_DIR)
    if (!target.startsWith(root + sep) || !statSync(target).isFile()) return null
    return target
  } catch {
    return null
  }
}

function serveStatic(res, file) {
  const full = join(WEB_DIR, file)
  if (!existsSync(full)) return sendJson(res, 404, { ok: false, reason: 'not found' })
  res.writeHead(200, { 'content-type': MIME[extname(full)] || 'application/octet-stream', 'cache-control': 'no-cache' })
  res.end(readFileSync(full))
}

async function proxyJson(method, path, body) {
  const res = await fetch(DSH_BASE + API_PREFIX + path, {
    method,
    headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(300000),
  })
  const text = await res.text()
  try {
    return { status: res.status, body: JSON.parse(text) }
  } catch {
    return { status: res.status, body: { ok: false, message: text.slice(0, 300) } }
  }
}

const server = createServer(async (req, res) => {
  const url = new URL(req.url || '/', 'http://127.0.0.1')
  const path = url.pathname
  try {
    if (path === '/' || path === '/index.html') return serveStatic(res, 'index.html')
    if (path === '/app.js') return serveStatic(res, 'app.js')
    if (path === '/style.css') return serveStatic(res, 'style.css')
    if (path === '/favicon.ico') {
      const icon = join(ROOT, 'assets', 'app.ico')
      if (existsSync(icon)) {
        res.writeHead(200, { 'content-type': 'image/x-icon' })
        res.end(readFileSync(icon))
        return
      }
      return sendJson(res, 404, { ok: false })
    }

    if (path === '/api/overview') {
      const state = readState()
      const docs = listDocs()
      const engine = await engineStatus()
      const settings = readSettings()
      sendJson(res, 200, {
        ok: true,
        engine: {
          online: engine.online,
          base: DSH_BASE,
          reason: engine.reason || '',
          config: (engine.snapshot && engine.snapshot.config) || settings || { enabled: true, pollIntervalMs: 8000, stablePolls: 2 },
        },
        state: {
          processed: (state.videos || []).length,
          lastObserved: state.lastObserved || { title: '', proc: '', at: 0 },
          lastDocx: state.lastDocx || '',
          seen: Object.keys(state.seen || {}).length,
        },
        videos: (state.videos || []).slice().sort((a, b) => (b.at || 0) - (a.at || 0)),
        docs,
      })
      return
    }

    if (path === '/api/live') {
      const fg = await currentForeground()
      const state = readState()
      const seen = state.seen || {}
      const alreadySeen = fg && fg.matched ? Object.hasOwn(seen, fg.matched) : false
      sendJson(res, 200, {
        ok: true,
        foreground: fg,
        alreadySeen,
        lastObserved: state.lastObserved || null,
        log: readLogTail(40),
      })
      return
    }

    if (path === '/api/engine' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const engine = await engineStatus()
      if (!engine.online) {
        sendJson(res, 503, { ok: false, reason: '总结引擎离线（DSH 未运行），无法修改参数' })
        return
      }
      const out = await proxyJson('POST', '/config', body)
      sendJson(res, out.status, out.body)
      return
    }

    if (path === '/api/scan' && req.method === 'POST') {
      const body = await readJsonBody(req)
      const engine = await engineStatus()
      if (!engine.online) {
        sendJson(res, 503, { ok: false, reason: '总结引擎离线（DSH 未运行），无法生成总结' })
        return
      }
      const out = await proxyJson('POST', '/scan', body)
      sendJson(res, out.status, out.body)
      return
    }

    if (path === '/api/file') {
      const file = safeFile(url.searchParams.get('path'))
      if (!file) return sendJson(res, 404, { ok: false, reason: '文件不存在或越界' })
      const stat = statSync(file)
      res.writeHead(200, {
        'content-type': MIME[extname(file).toLowerCase()] || 'application/octet-stream',
        'content-length': stat.size,
        'content-disposition': 'attachment; filename="' + encodeURIComponent(file.split(sep).pop()) + '"',
      })
      res.end(readFileSync(file))
      return
    }

    sendJson(res, 404, { ok: false, reason: 'not found' })
  } catch (error) {
    sendJson(res, 500, { ok: false, reason: error && error.message ? error.message : String(error) })
  }
})

function openBrowser(url) {
  if (!OPEN_BROWSER) return
  try {
    spawn('cmd', ['/c', 'start', '', url], { windowsHide: true, detached: true, stdio: 'ignore' }).unref()
  } catch { /* 打不开浏览器就手动访问 */ }
}

server.on('error', (error) => {
  if (error && error.code === 'EADDRINUSE') {
    console.log('[bili-notes] 端口 ' + PORT + ' 已被占用，直接打开已有实例：http://127.0.0.1:' + PORT)
    if (process.env.BILI_NOTES_OPEN_BROWSER !== '0') openBrowser('http://127.0.0.1:' + PORT)
    process.exit(0)
  }
  console.error('[bili-notes] 启动失败：', error)
  process.exit(1)
})

server.listen(PORT, '127.0.0.1', () => {
  console.log('[bili-notes] 控制台已启动：http://127.0.0.1:' + PORT)
  console.log('[bili-notes] 输出目录：' + OUT_DIR)
  console.log('[bili-notes] 总结引擎：' + DSH_BASE + '（离线也能查看历史笔记）')
  if (process.env.BILI_NOTES_OPEN_BROWSER !== '0') openBrowser('http://127.0.0.1:' + PORT)
})
